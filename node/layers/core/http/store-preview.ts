import { Request } from "express";
import { getPublicStoreSettings, StoreNotLiveError } from "../../aws/dynamodb/dynamo-entities/store";
import { previewTokenExpiry } from "../../aws/dynamodb/dynamo-entities/store-preview";

/*
 * Stage AD: a store that isn't live, opened with its private link (`X-Store-Preview`). Only the
 * storefront data and the cart's quote accept it. Everything that makes something (orders, gift
 * cards, messages, rewards) still goes through `getPublicStoreSettings` alone, so it's refused
 * until the store is live. A suspended store never opens.
 */
export const PREVIEW_HEADER = "x-store-preview";

/** When the request's preview link ends (ms), or null when it has none that works. */
export async function previewUntil(req: Request, storeId: string): Promise<number | null> {
  const token = req.header(PREVIEW_HEADER);
  return token ? previewTokenExpiry(storeId, token, Date.now()) : null;
}

/** A live store, or one being previewed; otherwise throws the storefront's errors. */
export async function assertStoreOpenOrPreviewed(req: Request, storeId: string): Promise<void> {
  try {
    await getPublicStoreSettings(storeId);
  } catch (e) {
    if (!(e instanceof StoreNotLiveError) || (await previewUntil(req, storeId)) === null) throw e;
  }
}
