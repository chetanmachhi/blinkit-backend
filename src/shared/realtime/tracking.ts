import { IOrder } from "../models/order.model";
import { IStore } from "../models/store.model";
import { OrderStatus } from "../constants/enums";
import { estimateTravelMinutes } from "../utils/geo.util";
import { RiderLocation, getRiderLocations } from "./riderLocation";

export interface TrackingPoint {
  lat: number;
  lng: number;
}

/** Everything a map needs to draw one order. */
export interface OrderTrackingView {
  /** True while the rider's live position is shared (out for delivery). */
  live: boolean;
  store: (TrackingPoint & { name: string; address: string }) | null;
  drop: (TrackingPoint & { addressLine: string }) | null;
  rider: {
    id: string;
    name: string;
    phone: string;
    vehicleNumber?: string;
    location: RiderLocation | null;
  } | null;
  /** Minutes from the rider's position to the drop, when live. */
  riderEtaMinutes: number | null;
}

export const storePoint = (store?: IStore | null): OrderTrackingView["store"] => {
  const coords = store?.location?.coordinates;
  if (!store || !coords || coords.length !== 2) return null;
  return { lat: coords[1], lng: coords[0], name: store.name, address: store.address };
};

export const dropPoint = (order: IOrder): OrderTrackingView["drop"] => {
  const c = order.deliveryAddress?.coordinates;
  if (!c || typeof c.lat !== "number" || typeof c.lng !== "number") return null;
  return { lat: c.lat, lng: c.lng, addressLine: order.deliveryAddress.addressLine };
};

/**
 * Tracking view for one order. The rider's position is only included once the
 * order is out for delivery, so customers never see riders before pickup.
 */
export const buildOrderTrackingView = async (
  order: IOrder,
  store: IStore | null
): Promise<OrderTrackingView> => {
  const live = order.status === OrderStatus.OUT_FOR_DELIVERY && !!order.riderId;
  const drop = dropPoint(order);

  let location: RiderLocation | null = null;
  if (live && order.riderId) {
    const riderId = order.riderId.toString();
    location = (await getRiderLocations([riderId])).get(riderId) ?? null;
  }

  const riderEtaMinutes =
    location && drop ? estimateTravelMinutes(location.lat, location.lng, drop.lat, drop.lng) : null;

  return {
    live,
    store: storePoint(store),
    drop,
    rider:
      order.riderId && order.rider
        ? {
            id: order.riderId.toString(),
            name: order.rider.name,
            phone: order.rider.phone,
            vehicleNumber: order.rider.vehicleNumber,
            location,
          }
        : null,
    riderEtaMinutes,
  };
};
