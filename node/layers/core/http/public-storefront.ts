import { Request, Response } from "express";
import geoip from "geoip-lite";

import { appConstants } from "../../../constants";
import {
  getPublicStoreInventoryData,
  getStoreInventoryData,
  StoreNotLiveError,
  StoreRecordNotFoundError,
  StoreUnavailableError,
  toPublicInventory,
} from "../../aws/dynamodb/dynamo-entities/store";
import { StoreCurrency, StoreInventoryData } from "../interfaces/store";
import { getClientIp, resolveCurrencyFromGeo } from "../utils";
import { CACHE_CONTROL, setCacheControl } from "./cache";
import { log } from "../logger";
import { liveCustomHost } from "../store-url";
import { previewUntil } from "./store-preview";

/** `ownDomain`: the store's live own domain (9.8 phase 2), for canonical and share links. */
export type PublicStorefront = StoreInventoryData & { storeId: string; ownDomain?: string; preview?: { expiresAt: number } };

const ownDomainOf = (slug: string | undefined): { ownDomain?: string } => {
  const host = slug ? liveCustomHost(slug) : null;
  return host ? { ownDomain: host } : {};
};

/*
 * Make the shopper's currency (from their location) the default, but only if the store offers it;
 * otherwise the store's own default stays. Before 3.1 a store without the shopper's currency was
 * left with no default at all, and the storefront showed no prices.
 */
export function withShopperCurrency(currencies: StoreCurrency[], shopperCode: string): StoreCurrency[] {
  if (!currencies.some((c) => c.currencyCode === shopperCode)) return currencies;
  return currencies.map((c) => ({ ...c, currencyIsDefault: c.currencyCode === shopperCode }));
}

export const storeNotFound = (res: Response): void => {
  setCacheControl(res, CACHE_CONTROL.none);
  res.status(appConstants.HTTP_STATUS_CODE_NOT_FOUND).send({ code: "STORE_NOT_FOUND", message: "Store not found" });
};

/*
 * The public storefront response, shared by GET /store/inventory/get-data-public/:storeId and
 * GET /store/public/storefront/:slug (3.1): only what a shopper may see (2.4), the shopper's
 * currency as default when offered, and the storeId (the cart and contact form need it).
 * 404 STORE_NOT_FOUND / STORE_UNAVAILABLE; both are 404 because a suspension can be lifted.
 * A store that isn't LIVE yet (P.2) answers 200 with a "Coming soon" body: `settings.storeStatus`
 * is DRAFT or IN_REVIEW, the settings are cut to name, logo and look (`comingSoonSettings`), and
 * there are no categories or items. Members preview the real store through get-data, and anyone with
 * its private link sees the real store here, with `preview.expiresAt` (Stage AD, `store-preview`).
 */
export async function sendPublicStorefront(req: Request, res: Response, storeId: string, slug?: string): Promise<void> {
  try {
    const data = await getPublicStoreInventoryData(storeId);
    const body: PublicStorefront = {
      storeId,
      ...data,
      ...ownDomainOf(slug),
      settings: { ...data.settings, currencies: withShopperCurrency(data.settings.currencies, shopperCurrency(req)) },
    };
    setCacheControl(res, CACHE_CONTROL.storefront);
    res.send(body);
  } catch (e) {
    if (e instanceof StoreNotLiveError) {
      setCacheControl(res, CACHE_CONTROL.none);
      try {
        res.send((await previewedStorefront(req, storeId)) ?? { storeId, settings: e.settings, categories: [], items: [] });
      } catch (err) {
        sendPublicError(res, err);
      }
      return;
    }
    sendPublicError(res, e);
  }
}

/* Stage AD: the whole store that isn't live, for a request with its private link; else null. */
async function previewedStorefront(req: Request, storeId: string): Promise<PublicStorefront | null> {
  const expiresAt = await previewUntil(req, storeId);
  if (expiresAt === null) return null;
  const data = toPublicInventory(await getStoreInventoryData(storeId));
  return {
    storeId,
    ...data,
    settings: { ...data.settings, currencies: withShopperCurrency(data.settings.currencies, shopperCurrency(req)) },
    preview: { expiresAt },
  };
}

/* The shopper's currency code from their IP (USD when unknown). */
export function shopperCurrency(req: Request): string {
  const ip = getClientIp(req);
  return ip ? resolveCurrencyFromGeo(geoip.lookup(ip)) : appConstants.CURRENCY_USD;
}

/* 404 STORE_NOT_FOUND / STORE_UNAVAILABLE / STORE_NOT_LIVE (P.2) for those errors, otherwise a 500. */
export function sendPublicError(res: Response, e: unknown): void {
  setCacheControl(res, CACHE_CONTROL.none);
  if (e instanceof StoreRecordNotFoundError) {
    storeNotFound(res);
    return;
  }
  if (e instanceof StoreUnavailableError) {
    res.status(appConstants.HTTP_STATUS_CODE_NOT_FOUND).send({ code: "STORE_UNAVAILABLE", message: "Store unavailable" });
    return;
  }
  if (e instanceof StoreNotLiveError) {
    res.status(appConstants.HTTP_STATUS_CODE_NOT_FOUND).send({ code: "STORE_NOT_LIVE", message: "Store not live yet" });
    return;
  }
  log.error({ err: e }, "In public storefront");
  res
    .status(appConstants.HTTP_STATUS_CODE_INTERNAL_SERVER_ERROR)
    .send({ message: appConstants.HTTP_ERROR_MSG_INTERNAL_SERVER_ERROR });
}
