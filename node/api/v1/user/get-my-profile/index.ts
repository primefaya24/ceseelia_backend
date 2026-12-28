// Imports
import {Request, Response, Router} from 'express';
import dotenv from 'dotenv';
import {appConstants} from "../../../../constants";
import {getAuth, validateAndExecuteHttpApiRoute} from "../../../../layers/core/http";
import {
    createUserRecordsFromCognito,
    findUserIdByCognitoId,
    getMyProfile,
    ProfileNotFoundError,
    recordLastSeen,
    updateUserLocale,
} from '../../../../layers/aws/dynamodb/dynamo-entities/user';
import {getCognitoUserAttributes} from "../../../../layers/aws/cognito";
import {claimStoreInvites, listUserStores} from "../../../../layers/aws/dynamodb/dynamo-entities/membership";
import {claimToolInvites, listUserToolIds} from "../../../../layers/aws/dynamodb/dynamo-entities/tool-access";
import {TOOL_IDS} from "../../../../layers/tools/registry";
import {sendUserLookupError} from "../user-errors";
import { adminMfaOk } from "../../../../layers/core/admin-mfa";
import { log } from "../../../../layers/core/logger";
dotenv.config();

/*
* Request/Response interfaces
*/
interface ReqBody {
}

interface ResBody {
    profile: any;
}

/*
* Module Route
*/
export default function registerRoute(router: Router): void {
    router.get('/get-my-profile', (req: Request, res: Response): void => {
        validateAndExecuteHttpApiRoute(req, res, pureRequestParams, validRequestParams, executeRouteCore);
    });

    router.get('/get-my-profile/:userPreferredLocale', (req: Request, res: Response): void => {
        validateAndExecuteHttpApiRoute(req, res, pureRequestParams, validRequestParams, executeRouteCore);
    });
};

/*
* Ensure request params are pure
*/
function pureRequestParams(req: Request): boolean {
    return true;
}

/*
* Ensure request params are valid
*/
function validRequestParams(req: Request): boolean {
    // The optional locale is saved on the profile, so only accept supported ones.
    const locale = req.params.userPreferredLocale;
    return locale === undefined || appConstants.SUPPORTED_LOCALES.includes(locale);
}

/*
* Route controller logic
*/
async function executeRouteCore(req: Request, res: Response): Promise<void> {
    try {
        // Extract data
        const auth = getAuth(res);
        const { cognitoId, isAdmin } = auth;
        const userPreferredLocale = req.params.userPreferredLocale;

        // Get user UUID. The OnUserRegister Lambda normally created the rows at sign-up; if its write
        // failed, create them now from the user pool's verified attributes (progress.md 1.1d).
        let userId = await findUserIdByCognitoId(cognitoId);
        if (!userId) {
            const attrs = await getCognitoUserAttributes(cognitoId);
            userId = attrs ? await createUserRecordsFromCognito(attrs) : null;
            if (!userId) {
                throw new ProfileNotFoundError();
            }
        }

        // Fetch user profile
        const profile = await getMyProfile(userId);
        if (!profile.info) {
            throw new ProfileNotFoundError();
        }
        profile.info["userIsAdmin"] = isAdmin;
        // AC: an admin without two-step verification is sent to set it up. Only a hint for the
        // webapp: every admin route checks for itself, so a failed lookup mustn't block sign-in.
        if (isAdmin) {
            try {
                profile.adminMfaRequired = !(await adminMfaOk(auth));
            } catch (e) {
                log.error({ err: e }, "In get-my-profile: two-step lookup failed");
            }
        }
        // Pending store invites for this (verified) email become memberships (progress.md 1.4c).
        // A failure here mustn't block sign-in; the next profile load retries.
        try {
            await claimStoreInvites(userId, profile.info["userEmailAddress"]);
        } catch (e) {
            log.error({ err: e }, "In get-my-profile: claiming store invites failed");
        }
        // AB: the same for tools shared with this email, then the tools they have (the menu's Tools
        // item). Tools are an extra, so a failure here never holds up signing in.
        try {
            await claimToolInvites(userId, profile.info["userEmailAddress"]);
            profile.tools = isAdmin ? TOOL_IDS : await listUserToolIds(userId);
        } catch (e) {
            log.error({ err: e }, "In get-my-profile: tools failed");
        }
        // W.1: last seen, for Admin › Users. Best effort, and never waited for.
        recordLastSeen(userId).catch((e) => log.error({ err: e }, "In get-my-profile: last seen failed"));
        // Stores this user is a member of, with their role (progress.md 1.2)
        profile.stores = await listUserStores(userId);

        // Update locale if applicable
        if (userPreferredLocale) {
            await updateUserLocale(userId, userPreferredLocale);
        }

        // Respond to user
        res.send(profile);
    } catch (e) {
        if (sendUserLookupError(e, res)) {
            return;
        }
        log.error({ err: e }, "In user/get-my-profile");
        res.status(appConstants.HTTP_STATUS_CODE_INTERNAL_SERVER_ERROR).send({message: appConstants.HTTP_ERROR_MSG_INTERNAL_SERVER_ERROR});
    }
}