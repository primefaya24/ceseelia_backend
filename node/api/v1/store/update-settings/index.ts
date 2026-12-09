// Imports
import { Request, Response, Router } from "express";
import dotenv from "dotenv";
import { validateAndExecuteHttpApiRoute, storeMember } from "../../../../layers/core/http";
import { S3_STORAGE_BUCKET_NAME } from "../../../../config";
import { CURRENCY_CODES } from "../../../../constants/input-limits";
import { appConstants } from "../../../../constants";
import {
  isStoreSettingsPure,
  isStoreSettingsValid,
  StoreSettings,
} from "../../../../layers/core/interfaces/store";
import { StoreRecordNotFoundError, updateStoreSettings } from "../../../../layers/aws/dynamodb/dynamo-entities/store";
import { giftCardCurrenciesInUse } from "../../../../layers/aws/dynamodb/dynamo-entities/gift-card";
import { deleteS3Keys, listPrefixFiles } from "../../../../layers/aws/s3";
import {
  cleanUpS3Folder,
  extractStoreHeaderStripImageUri,
  extractStorePromoImageUris,
  isUlid,
} from "../../../../layers/core/utils";
import { markImagesKept } from "../../../../layers/aws/s3/image-upload";
import { log } from "../../../../layers/core/logger";
dotenv.config();

/*
 * Request/Response interfaces
 */
interface ReqBody {}

interface ResBody {}

/*
 * Module Route
 */
export default function registerRoute(router: Router): void {
  router.put("/update-settings", (req: Request, res: Response): void => {
    validateAndExecuteHttpApiRoute(
      req,
      res,
      pureRequestParams,
      validRequestParams,
      executeRouteCore,
      true,
      storeMember((req) => req.body.storeId)
    );
  });
};

/*
 * Ensure request params are pure
 */
function pureRequestParams(req: Request): boolean {
  return (
    isUlid(req.body.storeId) &&
    isStoreSettingsPure(req.body.storeSettings)
  );
}

/*
 * Ensure request params are valid
 */
function validRequestParams(req: Request): boolean {
  return (
    isStoreSettingsValid(req.body.storeSettings, req.body.storeId)
  );
}

/*
 * Route controller logic
 */
async function executeRouteCore(req: Request, res: Response): Promise<void> {
  try {
    // Extract params
    const storeId = req.body.storeId;
    const storeSettings: StoreSettings = req.body.storeSettings;

    // Stage X: a gift card only pays in its own currency, so one with money on it keeps that currency.
    const offered = storeSettings.currencies.map((c) => c.currencyCode as string);
    if (offered.length < CURRENCY_CODES.length) {
      const stuck = (await giftCardCurrenciesInUse(storeId)).filter((c) => !offered.includes(c));
      if (stuck.length > 0) {
        res.status(409).send({ code: "GIFT_CARD_CURRENCY", message: `Gift cards in ${stuck.join(" and ")} still have money on them, so keep that currency.`, currencies: stuck });
        return;
      }
    }

    // Keep the images these settings use (clear their pending tag, 2.3d) before saving them
    await markImagesKept([
      storeSettings.storeInfo.logoUri,
      extractStoreHeaderStripImageUri(storeSettings),
      ...extractStorePromoImageUris(storeSettings),
    ]);

    // Persist first, so a failed write never deletes images the stored settings still reference
    await updateStoreSettings(storeId, storeSettings);

    // Clean up s3 leaks - store logo
    await cleanUpS3Folder(`store/${storeId}/images/logo/`, [
      storeSettings.storeInfo.logoUri,
    ]);

    // Clean up s3 leaks - store header strip
    await cleanUpS3Folder(`store/${storeId}/images/header/`, [
      extractStoreHeaderStripImageUri(storeSettings),
    ]);

    // Clean up s3 leaks - store promos
    await cleanUpS3Folder(
      `store/${storeId}/images/promo/`,
      extractStorePromoImageUris(storeSettings)
    );

    // Respond to user
    res.send();
  } catch (e) {
    if (e instanceof StoreRecordNotFoundError) {
      res.status(appConstants.HTTP_STATUS_CODE_NOT_FOUND).send({ message: e.message });
      return;
    }
    log.error({ err: e }, "In store/update-settings");
    res
      .status(appConstants.HTTP_STATUS_CODE_INTERNAL_SERVER_ERROR)
      .send({ message: appConstants.HTTP_ERROR_MSG_INTERNAL_SERVER_ERROR });
  }
}
