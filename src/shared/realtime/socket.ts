import http from "http";
import { Types } from "mongoose";
import { Server, Socket } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { loadEnv } from "../config/loadEnv";
import { verifyAccessToken } from "../utils/jwt.util";
import { User } from "../models/user.model";
import { Order } from "../models/order.model";
import { Role } from "../constants/enums";
import { connectRedis, closeRedis } from "./redis";

/**
 * Live tracking push channel (server -> client only).
 *
 * Riders send GPS over REST (PATCH /api/v1/delivery/me/location); this
 * channel only fans those updates out. Clients may only ask to join rooms:
 *   order:<orderId>  the customer who placed it, or store staff of its store
 *   store:<storeId>  store staff assigned to that store
 * The Redis adapter lets every server process (monolith or split modules)
 * deliver events published by any other one.
 */

export const REALTIME_EVENTS = {
  RIDER_LOCATION: "rider:location",
  ORDER_UPDATED: "order:updated",
  TRACK_ORDER: "track:order",
  UNTRACK_ORDER: "untrack:order",
  TRACK_STORE: "track:store",
  UNTRACK_STORE: "untrack:store",
} as const;

export const ROOMS = {
  order: (orderId: string): string => `order:${orderId}`,
  store: (storeId: string): string => `store:${storeId}`,
};

interface SocketUser {
  id: string;
  role: Role;
  storeIds: string[];
}

type Ack = (result: { ok: boolean; message?: string }) => void;

let io: Server | null = null;

const getRealtimeEnv = (): { redisUrl: string; accessSecret: string } => {
  loadEnv();
  const redisUrl = process.env.REDIS_URL;
  const accessSecret = process.env.JWT_ACCESS_SECRET;
  const missing = [!redisUrl && "REDIS_URL", !accessSecret && "JWT_ACCESS_SECRET"].filter(
    Boolean
  );
  if (missing.length > 0) {
    throw new Error(`Missing required environment variable(s): ${missing.join(", ")}`);
  }
  return { redisUrl: redisUrl!, accessSecret: accessSecret! };
};

/** Store staff (role ADMIN) with no storeIds may access every store, same as storeScope. */
const canAccessStore = (user: SocketUser, storeId: string): boolean =>
  user.role === Role.ADMIN &&
  (user.storeIds.length === 0 || user.storeIds.includes(storeId));

const safeAck = (ack: unknown): Ack =>
  typeof ack === "function" ? (ack as Ack) : () => undefined;

const registerHandlers = (socket: Socket): void => {
  const user = socket.data.user as SocketUser;

  socket.on(REALTIME_EVENTS.TRACK_ORDER, async (orderId: unknown, ack: unknown) => {
    const reply = safeAck(ack);
    try {
      if (typeof orderId !== "string" || !Types.ObjectId.isValid(orderId)) {
        return reply({ ok: false, message: "Invalid order ID" });
      }
      const order = await Order.findById(orderId, { userId: 1, storeId: 1 }).lean();
      const allowed =
        !!order &&
        ((user.role === Role.CUSTOMER && order.userId.toString() === user.id) ||
          canAccessStore(user, order.storeId.toString()));
      if (!allowed) {
        return reply({ ok: false, message: "Order not found" });
      }
      await socket.join(ROOMS.order(orderId));
      reply({ ok: true });
    } catch (error) {
      console.error("[Realtime] track:order failed:", (error as Error).message);
      reply({ ok: false, message: "Could not track order" });
    }
  });

  socket.on(REALTIME_EVENTS.UNTRACK_ORDER, async (orderId: unknown) => {
    if (typeof orderId === "string") await socket.leave(ROOMS.order(orderId));
  });

  socket.on(REALTIME_EVENTS.TRACK_STORE, async (storeId: unknown, ack: unknown) => {
    const reply = safeAck(ack);
    if (typeof storeId !== "string" || !Types.ObjectId.isValid(storeId)) {
      return reply({ ok: false, message: "Invalid store ID" });
    }
    if (!canAccessStore(user, storeId)) {
      return reply({ ok: false, message: "Forbidden" });
    }
    await socket.join(ROOMS.store(storeId));
    reply({ ok: true });
  });

  socket.on(REALTIME_EVENTS.UNTRACK_STORE, async (storeId: unknown) => {
    if (typeof storeId === "string") await socket.leave(ROOMS.store(storeId));
  });
};

/**
 * Attaches socket.io (with the Redis adapter) to the HTTP server.
 * Throws if REDIS_URL is missing or Redis is unreachable: Redis is required.
 * Returns a cleanup function for graceful shutdown.
 */
export const initRealtime = async (
  server: http.Server,
  options: { corsOrigins: string[]; tag: string }
): Promise<() => Promise<void>> => {
  const { redisUrl, accessSecret } = getRealtimeEnv();
  const { pub, sub } = await connectRedis(redisUrl, options.tag);

  const instance = new Server(server, {
    cors: { origin: options.corsOrigins, credentials: true },
    // Riders never use the socket; viewers only receive small JSON events.
    maxHttpBufferSize: 10 * 1024,
    pingInterval: 25000,
    pingTimeout: 20000,
  });
  instance.adapter(createAdapter(pub, sub, { key: "swiftly:socket.io" }));

  instance.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== "string" || !token) {
      return next(new Error("unauthorized"));
    }
    try {
      const payload = verifyAccessToken(token, accessSecret);
      const user = await User.findById(payload.sub, { role: 1, isActive: 1, storeIds: 1 }).lean();
      if (!user || !user.isActive || user.role === Role.RIDER) {
        return next(new Error("unauthorized"));
      }
      const socketUser: SocketUser = {
        id: user._id.toString(),
        role: user.role,
        storeIds: (user.storeIds || []).map((id) => id.toString()),
      };
      socket.data.user = socketUser;
      next();
    } catch {
      next(new Error("unauthorized"));
    }
  });

  instance.on("connection", registerHandlers);

  io = instance;
  console.log(`${options.tag} Realtime (socket.io + Redis adapter) ready`);

  return async () => {
    instance.disconnectSockets(true);
    io = null;
    await closeRedis();
  };
};

/**
 * Broadcasts to the given rooms in a single publish. No-op before
 * initRealtime() (e.g. scripts), so callers never need to guard.
 */
export const emitToRooms = (rooms: string[], event: string, payload: unknown): void => {
  if (!io || rooms.length === 0) return;
  io.to([...new Set(rooms)]).emit(event, payload);
};

/** Tell viewers an order changed (status or rider), so they refetch it. */
export const emitOrderUpdated = (order: {
  _id: { toString(): string };
  storeId: { toString(): string };
  status: string;
  riderId?: { toString(): string } | null;
}): void => {
  const orderId = order._id.toString();
  emitToRooms(
    [ROOMS.order(orderId), ROOMS.store(order.storeId.toString())],
    REALTIME_EVENTS.ORDER_UPDATED,
    { orderId, status: order.status, riderId: order.riderId ? order.riderId.toString() : null }
  );
};
