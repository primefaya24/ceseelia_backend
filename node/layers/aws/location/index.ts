import { AutocompleteCommand, GeocodeCommand, GeoPlacesClient, GetPlaceCommand } from "@aws-sdk/client-geo-places";
import { CalculateRouteMatrixCommand, GeoRoutesClient } from "@aws-sdk/client-geo-routes";
import { appConstants } from "../../../constants";
import { createRateLimiter } from "../../core/http/rate-limit";
import { DeliveryDistance } from "../../core/local-delivery";
import { log } from "../../core/logger";

/*
 * Amazon Location Service (progress.md W.4): finding addresses and driving distances. About
 * US$0.0005 a lookup, so every public use is rate limited by its route and `dailyCap` bounds a
 * day's bill (in memory, like the other limiters). Addresses are never logged. Results are only
 * cached for a while, as Amazon's terms ask; the merchant's start address uses the "Stored" price,
 * which allows keeping it.
 */
const config = { region: appConstants.DEFAULT_REGION, maxAttempts: 2, requestHandler: { requestTimeout: 3000, connectionTimeout: 2000 } };
const places = new GeoPlacesClient(config);
const routes = new GeoRoutesClient(config);

export const DAY_MS = 24 * 60 * 60_000;
export const dailyCap = createRateLimiter({ windowMs: DAY_MS, max: 20_000 });
export class LocationCapError extends Error {}
function count(): void {
  if (!dailyCap.take("all").ok) throw new LocationCapError("Daily address lookup cap reached");
}

const COUNTRIES: Record<string, string> = { CA: "CAN", US: "USA", AU: "AUS" };
const countryFilter = (country?: string) => (country && COUNTRIES[country] ? [COUNTRIES[country]] : Object.values(COUNTRIES));

export interface AddressInput {
  line1: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
}
export type Position = [number, number];
export interface LocatedAddress {
  label: string;
  position: Position;
  country: string;
  /** The province / state code. */
  region: string;
}

const EXACT = new Set(["PointAddress", "InterpolatedAddress", "SecondaryAddress"]);
/** A whole Canadian postal code in a town is about a block; a rural one (second character 0) can be a county. */
const URBAN_CA_POSTAL = /\b[A-Z][1-9][A-Z] ?\d[A-Z]\d\b/;

/*
 * Where an address is, or null when the match isn't good enough to charge by: it must be a real
 * house number in the right town or postal code, or (new streets) an urban Canadian postal code.
 */
export async function locateAddress(text: string, opts: { country?: string; keep?: boolean } = {}): Promise<LocatedAddress | null> {
  count();
  const res = await places.send(
    new GeocodeCommand({
      QueryText: text,
      MaxResults: 1,
      Filter: { IncludeCountries: countryFilter(opts.country) },
      ...(opts.keep ? { IntendedUse: "Storage" as const } : {}),
    })
  );
  const r = res.ResultItems?.[0];
  if (!r?.Position || r.Position.length < 2) return null;
  const overall = r.MatchScores?.Overall ?? 0;
  const c = r.MatchScores?.Components?.Address;
  const rightPlace = (c?.Locality ?? 0) >= 0.5 || (c?.District ?? 0) >= 0.5 || (c?.PostalCode ?? 0) >= 0.8;
  const exact = EXACT.has(r.PlaceType ?? "") && overall >= 0.6 && rightPlace;
  const block = r.PlaceType === "PostalCode" && (c?.PostalCode ?? 0) === 1 && URBAN_CA_POSTAL.test(r.Address?.PostalCode ?? r.Title ?? "");
  if (!exact && !block) return null;
  return {
    label: r.Address?.Label ?? r.Title ?? text,
    position: [r.Position[0], r.Position[1]],
    country: r.Address?.Country?.Code2 ?? "",
    region: r.Address?.Region?.Code ?? r.Address?.Region?.Name ?? "",
  };
}

/* As the crow flies, in km: never longer than the drive. */
export function straightKm(a: Position, b: Position): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b[1] - a[1]) / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(rad(b[0] - a[0]) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

async function drivingKm(from: Position, to: Position): Promise<number> {
  count();
  const res = await routes.send(
    new CalculateRouteMatrixCommand({
      Origins: [{ Position: from }],
      Destinations: [{ Position: to }],
      TravelMode: "Car",
      RoutingBoundary: { Unbounded: true },
      // The same address must cost the same at rush hour.
      Traffic: { Usage: "IgnoreTrafficData" },
    })
  );
  const cell = res.RouteMatrix?.[0]?.[0];
  if (!cell || cell.Error || typeof cell.Distance !== "number") throw new Error(`No route (${cell?.Error ?? "empty"})`);
  return cell.Distance / 1000;
}

const CACHE_MS = 30 * 60_000;
const CACHE_MAX = 5_000;
const cache = new Map<string, { at: number; value: DeliveryDistance }>();
export const forgetDistances = () => cache.clear();

/*
 * The driving distance from a store to a delivery address; never throws. Past `limitKm` in a
 * straight line the drive isn't measured (it can only be longer). Kept for 30 minutes so the quote
 * and the order that follows agree and cost one lookup; failures aren't kept. `allow` is asked
 * only when a lookup is really needed (the route's rate limit).
 */
export async function deliveryDistance(from: Position, limitKm: number, a: AddressInput, allow: () => boolean = () => true): Promise<DeliveryDistance> {
  const text = `${a.line1}, ${a.city}, ${a.region} ${a.postalCode}`;
  const key = JSON.stringify([from, limitKm, text.toLowerCase(), a.country]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  if (!allow()) return { problem: "UNAVAILABLE" };
  try {
    const found = await locateAddress(text, { country: a.country });
    let value: DeliveryDistance;
    if (!found) value = { problem: "NOT_FOUND" };
    else {
      const straight = straightKm(from, found.position);
      value = { km: straight > limitKm + 1 ? straight : await drivingKm(from, found.position) };
    }
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, { at: Date.now(), value });
    return value;
  } catch (e) {
    log.error({ err: { name: (e as Error)?.name, message: (e as Error)?.message } }, "[location] delivery distance failed");
    return { problem: "UNAVAILABLE" };
  }
}

/* Addresses that start like `text`, nearest to `near` first. */
export async function suggestAddresses(text: string, opts: { country?: string; near?: Position } = {}): Promise<{ id: string; label: string }[]> {
  count();
  const res = await places.send(
    new AutocompleteCommand({
      QueryText: text,
      MaxResults: 5,
      Filter: { IncludeCountries: countryFilter(opts.country) },
      ...(opts.near ? { BiasPosition: opts.near } : {}),
    })
  );
  return (res.ResultItems ?? [])
    .filter((r) => EXACT.has(r.PlaceType ?? "") && r.PlaceId && r.Address?.Label)
    .map((r) => ({ id: r.PlaceId as string, label: r.Address!.Label as string }));
}

/* A picked suggestion's address, for the checkout's boxes. */
export async function addressOfPlace(id: string): Promise<AddressInput | null> {
  count();
  const a = (await places.send(new GetPlaceCommand({ PlaceId: id, IntendedUse: "Storage" }))).Address;
  const country = a?.Country?.Code2 ?? "";
  if (!a?.Street || !COUNTRIES[country]) return null;
  return {
    line1: [a.AddressNumber, a.Street].filter(Boolean).join(" "),
    city: a.Locality ?? a.District ?? "",
    region: a.Region?.Code ?? a.Region?.Name ?? "",
    // ZIP+4 is more than people type.
    postalCode: country === "US" ? (a.PostalCode ?? "").slice(0, 5) : (a.PostalCode ?? ""),
    country,
  };
}
