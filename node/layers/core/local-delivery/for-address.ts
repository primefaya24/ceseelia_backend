import { AddressInput, deliveryDistance } from "../../aws/location";
import { createRateLimiter } from "../http/rate-limit";
import type { StoreSettings } from "../interfaces/store";
import { DeliveryDistance, maxKm } from ".";

/*
 * How far a shopper's address is from this store (W.4), for `priceLines`; undefined when the store
 * has no local delivery (nothing is looked up). `general` must be the stored settings: the public
 * ones have no start position. 40 new lookups per IP per 10 minutes; past that, "can't check".
 */
export const distanceLimit = createRateLimiter({ windowMs: 10 * 60_000, max: 40 });

export async function distanceForAddress(
  general: Partial<StoreSettings["general"]> | undefined,
  address: AddressInput,
  ip: string | null | undefined
): Promise<DeliveryDistance | undefined> {
  const local = general?.localDelivery;
  if (!local?.enabled) return undefined;
  if (!local.position) return { problem: "UNAVAILABLE" };
  return deliveryDistance(local.position, maxKm(local), address, () => distanceLimit.take(`ip:${ip ?? "unknown"}`).ok);
}
