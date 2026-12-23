import { Types } from "mongoose";
import { User } from "../models/user.model";
import { getRedis } from "./redis";

/** Wire shape of a rider position (REST snapshots and socket events). */
export interface RiderLocation {
  lat: number;
  lng: number;
  /** Degrees clockwise from north, null if unknown */
  heading: number | null;
  /** metres per second */
  speed: number | null;
  /** metres */
  accuracy: number | null;
  /** ISO time the fix was taken */
  at: string;
}

/** Hot copy in Redis. A parked rider sends nothing (50 m rule), so keep it as long as the MongoDB fallback window. */
const CACHE_TTL_SECONDS = 15 * 60;
/** Older than this, a MongoDB fallback position is not shown as "live". */
const MAX_FALLBACK_AGE_MS = 15 * 60 * 1000;

const cacheKey = (riderId: string): string => `swiftly:rider:loc:${riderId}`;

export const cacheRiderLocation = async (
  riderId: string,
  location: RiderLocation
): Promise<void> => {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(cacheKey(riderId), JSON.stringify(location), "EX", CACHE_TTL_SECONDS);
  } catch (error) {
    console.error("[Realtime] Could not cache rider location:", (error as Error).message);
  }
};

const parse = (raw: string | null): RiderLocation | null => {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as RiderLocation;
  } catch {
    return null;
  }
};

/**
 * Latest known positions for the given riders: Redis first (one MGET),
 * then the persisted MongoDB copy for anyone missing, if it is recent.
 */
export const getRiderLocations = async (
  riderIds: string[]
): Promise<Map<string, RiderLocation>> => {
  const result = new Map<string, RiderLocation>();
  const ids = [...new Set(riderIds.filter((id) => Types.ObjectId.isValid(id)))];
  if (ids.length === 0) return result;

  const redis = getRedis();
  if (redis) {
    try {
      const values = await redis.mget(ids.map(cacheKey));
      values.forEach((raw, i) => {
        const loc = parse(raw);
        if (loc) result.set(ids[i], loc);
      });
    } catch (error) {
      console.error("[Realtime] Could not read rider locations:", (error as Error).message);
    }
  }

  const missing = ids.filter((id) => !result.has(id));
  if (missing.length > 0) {
    const riders = await User.find(
      { _id: { $in: missing }, lastLocation: { $ne: null } },
      { lastLocation: 1 }
    ).lean();
    const now = Date.now();
    for (const r of riders) {
      const last = r.lastLocation;
      if (!last?.at || now - new Date(last.at).getTime() > MAX_FALLBACK_AGE_MS) continue;
      result.set(r._id.toString(), {
        lat: last.point.coordinates[1],
        lng: last.point.coordinates[0],
        heading: last.heading ?? null,
        speed: last.speed ?? null,
        accuracy: last.accuracy ?? null,
        at: new Date(last.at).toISOString(),
      });
    }
  }

  return result;
};
