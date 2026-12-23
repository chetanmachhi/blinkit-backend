import { Types } from "mongoose";
import {
  Order,
  User,
  OrderStatus,
  RIDER_ACTIVE_STATUSES,
  RiderLocation,
  ROOMS,
  REALTIME_EVENTS,
  cacheRiderLocation,
  emitToRooms,
  toGeoJSON,
} from "../../../shared";
import { LocationInput } from "../validators/delivery.validator";

/** Fixes worse than this are too noisy to show on a map. */
const MAX_ACCURACY_METRES = 150;
/** Device clocks drift; fixes older than this are dropped. */
const MAX_FIX_AGE_MS = 2 * 60 * 1000;
/** Redis holds the live copy; MongoDB is only written this often per rider. */
const PERSIST_INTERVAL_MS = 60 * 1000;

const lastPersistedAt = new Map<string, number>();

export interface LocationUpdateResult {
  /** True when the fix was broadcast to at least one viewer room. */
  shared: boolean;
  activeOrders: number;
  reason?: "no_active_orders" | "stale" | "inaccurate";
}

/**
 * Accepts a rider GPS fix: caches it in Redis, pushes it to the rooms that
 * may see it, and persists it to MongoDB at most once a minute.
 *   store:<id>  every store with an active order for this rider
 *   order:<id>  only orders already out for delivery (customer privacy)
 */
export const updateRiderLocation = async (
  riderId: string,
  input: LocationInput
): Promise<LocationUpdateResult> => {
  const now = Date.now();
  const fixTime = Math.min(input.recordedAt ?? now, now);
  if (now - fixTime > MAX_FIX_AGE_MS) {
    return { shared: false, activeOrders: 0, reason: "stale" };
  }
  if (input.accuracy != null && input.accuracy > MAX_ACCURACY_METRES) {
    return { shared: false, activeOrders: 0, reason: "inaccurate" };
  }

  const orders = await Order.find(
    { riderId: new Types.ObjectId(riderId), status: { $in: RIDER_ACTIVE_STATUSES } },
    { _id: 1, storeId: 1, status: 1 }
  ).lean();
  if (orders.length === 0) {
    return { shared: false, activeOrders: 0, reason: "no_active_orders" };
  }

  const location: RiderLocation = {
    lat: input.lat,
    lng: input.lng,
    heading: input.heading ?? null,
    speed: input.speed ?? null,
    accuracy: input.accuracy ?? null,
    at: new Date(fixTime).toISOString(),
  };

  await cacheRiderLocation(riderId, location);

  const rooms = [
    ...orders.map((o) => ROOMS.store(o.storeId.toString())),
    ...orders
      .filter((o) => o.status === OrderStatus.OUT_FOR_DELIVERY)
      .map((o) => ROOMS.order(o._id.toString())),
  ];
  emitToRooms(rooms, REALTIME_EVENTS.RIDER_LOCATION, { riderId, ...location });

  if (now - (lastPersistedAt.get(riderId) ?? 0) >= PERSIST_INTERVAL_MS) {
    lastPersistedAt.set(riderId, now);
    await User.updateOne(
      { _id: riderId },
      {
        $set: {
          lastLocation: {
            point: toGeoJSON(location.lat, location.lng),
            heading: location.heading,
            speed: location.speed,
            accuracy: location.accuracy,
            at: new Date(fixTime),
          },
        },
      }
    );
  }

  return { shared: true, activeOrders: orders.length };
};
