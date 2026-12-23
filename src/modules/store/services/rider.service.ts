import {
  User,
  Order,
  IOrder,
  Store,
  Role,
  OrderStatus,
  assignRiderToOrder,
  emitOrderUpdated,
  getRiderLocations,
  storePoint,
  dropPoint,
  RiderLocation,
  OrderTrackingView,
  RIDER_ACTIVE_STATUSES,
} from "../../../shared";

export interface StoreRiderView {
  id: string;
  name: string;
  phone: string;
  vehicleNumber?: string;
  isOnline: boolean;
  activeOrders: number;
}

export const listRiders = async (): Promise<StoreRiderView[]> => {
  const riders = await User.find({ role: Role.RIDER, isActive: true }).sort({ name: 1 });

  const activeCounts = await Order.aggregate<{ _id: unknown; count: number }>([
    {
      $match: {
        riderId: { $in: riders.map((r) => r._id) },
        status: { $in: RIDER_ACTIVE_STATUSES },
      },
    },
    { $group: { _id: "$riderId", count: { $sum: 1 } } },
  ]);
  const countById = new Map(activeCounts.map((c) => [String(c._id), c.count]));

  return riders.map((r) => ({
    id: r._id.toString(),
    name: r.name || "Delivery Partner",
    phone: r.phone,
    vehicleNumber: r.vehicleNumber,
    isOnline: r.isOnline !== false,
    activeOrders: countById.get(r._id.toString()) ?? 0,
  }));
};

/** Admin (re)assigns a rider; allowed until the order has been picked up. */
export const assignRider = async (
  storeId: string,
  orderId: string,
  riderId: string
): Promise<IOrder> => {
  const order = await assignRiderToOrder({ orderId, riderId, storeId, allowReassign: true });
  emitOrderUpdated(order);
  return order;
};

export interface LiveRiderView {
  id: string;
  name: string;
  phone: string;
  vehicleNumber?: string;
  location: RiderLocation | null;
  orders: {
    id: string;
    orderNumber: string;
    status: OrderStatus;
    drop: OrderTrackingView["drop"];
  }[];
}

export interface StoreLiveMapView {
  store: OrderTrackingView["store"];
  riders: LiveRiderView[];
}

/**
 * Snapshot for the store's live map: every rider holding an active order of
 * this store, with their last known position. Socket events update it live.
 */
export const getStoreLiveMap = async (storeId: string): Promise<StoreLiveMapView> => {
  const [store, orders] = await Promise.all([
    Store.findById(storeId),
    Order.find({
      storeId,
      riderId: { $ne: null },
      status: { $in: RIDER_ACTIVE_STATUSES },
    }).sort({ riderAssignedAt: 1 }),
  ]);

  const byRider = new Map<string, LiveRiderView>();
  for (const order of orders) {
    const riderId = order.riderId!.toString();
    let view = byRider.get(riderId);
    if (!view) {
      view = {
        id: riderId,
        name: order.rider?.name || "Delivery Partner",
        phone: order.rider?.phone || "",
        vehicleNumber: order.rider?.vehicleNumber,
        location: null,
        orders: [],
      };
      byRider.set(riderId, view);
    }
    view.orders.push({
      id: order._id.toString(),
      orderNumber: order.orderNumber,
      status: order.status,
      drop: dropPoint(order),
    });
  }

  const locations = await getRiderLocations([...byRider.keys()]);
  for (const [riderId, view] of byRider) {
    view.location = locations.get(riderId) ?? null;
  }

  return { store: storePoint(store), riders: [...byRider.values()] };
};
