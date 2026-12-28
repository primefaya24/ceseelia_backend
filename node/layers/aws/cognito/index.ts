// Imports
import { namesFromCognito } from "../../core/user-names";
import {
    CognitoIdentityProviderClient,
    SignUpCommand,
    SignUpCommandInput,
    SignUpCommandOutput,
    ConfirmSignUpCommand,
    ConfirmSignUpCommandInput,
    ConfirmSignUpCommandOutput,
    AdminInitiateAuthCommandOutput,
    ResendConfirmationCodeCommand,
    ResendConfirmationCodeCommandInput,
    ForgotPasswordCommand,
    ForgotPasswordCommandInput, ConfirmForgotPasswordCommand, ConfirmForgotPasswordCommandInput,
    AdminDeleteUserCommand,
    AdminGetUserCommand,
    AdminSetUserMFAPreferenceCommand,
    GetUserCommand,
    ListUsersCommand,
    ListUsersInGroupCommand,
    UserType
} from "@aws-sdk/client-cognito-identity-provider";
import {appConstants} from "../../../constants";
import {
    COGNITO_USER_POOL_CLIENT_ID,
    COGNITO_USER_POOL_CLIENT_SECRET,
    COGNITO_USER_POOL_ID
} from "../../../config";
import { createHmac } from 'crypto';
import jwt, { JwtHeader } from "jsonwebtoken";
import jwksClient, { JwksClient } from "jwks-rsa";
import { log } from "../../core/logger";

/*
* Clients
*/
const cognitoClient: CognitoIdentityProviderClient = new CognitoIdentityProviderClient({
    region: appConstants.DEFAULT_REGION,
});

const jwksClients: Map<string, jwksClient.JwksClient> = new Map();

function jwksClientForPool(userPoolId: string): jwksClient.JwksClient {
    let client = jwksClients.get(userPoolId);
    if (!client) {
        client = jwksClient({
            jwksUri: `https://cognito-idp.${appConstants.DEFAULT_REGION}.amazonaws.com/${userPoolId}/.well-known/jwks.json`,
            cache: true,
            cacheMaxEntries: 5,
            cacheMaxAge: 10 * 60 * 1000 // 10 minutes
        });
        jwksClients.set(userPoolId, client);
    }
    return client;
}

/*
* Helpers
*/
function calcCognitoSecretHash(username: string): string {
    const hmac = createHmac('sha256', COGNITO_USER_POOL_CLIENT_SECRET);
    hmac.update(`${username}${COGNITO_USER_POOL_CLIENT_ID}`);
    return hmac.digest('base64');
}

/*
* User Signup
*/
export async function signup(email: string, password: string): Promise<SignUpCommandOutput> {
    const signUpCommandInput: SignUpCommandInput = {
        ClientId: COGNITO_USER_POOL_CLIENT_ID,
        Username: email,
        Password: password,
        SecretHash: calcCognitoSecretHash(email),
    };
    const command = new SignUpCommand(signUpCommandInput);
    return await cognitoClient.send(command);
}

/*
* User Signup
*/
export async function confirmSignup(email: string, code: string): Promise<ConfirmSignUpCommandOutput> {
    const confirmSignUpCommandInput: ConfirmSignUpCommandInput = {
        ClientId: COGNITO_USER_POOL_CLIENT_ID,
        Username: email,
        ConfirmationCode: code,
        SecretHash: calcCognitoSecretHash(email),
    };
    const command = new ConfirmSignUpCommand(confirmSignUpCommandInput);
    return await cognitoClient.send(command);
}

/*
* Resend confirmation code
*/
export async function resendConfirmationCode(email: string): Promise<AdminInitiateAuthCommandOutput> {
    const resendConfirmationCodeCommandInput: ResendConfirmationCodeCommandInput = {
        ClientId: COGNITO_USER_POOL_CLIENT_ID,
        SecretHash: calcCognitoSecretHash(email),
        Username: email,
    };
    const command = new ResendConfirmationCodeCommand(resendConfirmationCodeCommandInput);
    return await cognitoClient.send(command);
}

/*
* Initialize forgot password flow
*/
export async function initForgotPasswordFlow(email: string): Promise<AdminInitiateAuthCommandOutput> {
    const forgotPasswordCommandInput: ForgotPasswordCommandInput = {
        ClientId: COGNITO_USER_POOL_CLIENT_ID,
        SecretHash: calcCognitoSecretHash(email),
        Username: email,
    };
    const command = new ForgotPasswordCommand(forgotPasswordCommandInput);
    return await cognitoClient.send(command);
}

/*
* Initialize forgot password flow
*/
export async function finalizeForgotPasswordFlow(email: string, password: string, confirmationCode: string): Promise<AdminInitiateAuthCommandOutput> {
    const confirmForgotPasswordCommandInput: ConfirmForgotPasswordCommandInput = {
        ClientId: COGNITO_USER_POOL_CLIENT_ID,
        SecretHash: calcCognitoSecretHash(email),
        Username: email,
        Password: password,
        ConfirmationCode: confirmationCode,
    };
    const command = new ConfirmForgotPasswordCommand(confirmForgotPasswordCommandInput);
    return await cognitoClient.send(command);
}

/**
 * Extract Cognito usernames from social login/user data
 */
function extractCognitoUsernamesFromCognitoData(
    userCognitoData: {
        userCognitoId: string;
        userSocialProviderType: string;
        userSocialProviderName: string;
        userSocialProviderUserId: string;
    }[]
): string[] {
    const cognitoUsernames: string[] = [];

    for (const user of userCognitoData) {
        if (user.userSocialProviderType.length === 0) {
            cognitoUsernames.push(user.userCognitoId);
        } else {
            cognitoUsernames.push(`${user.userSocialProviderName}_${user.userSocialProviderUserId}`);
        }
    }

    return cognitoUsernames;
}

/**
 * Delete user(s) from Cognito
 */
export async function deleteUser(
    userCognitoData: any[]
): Promise<void> {
    try {
        const cognitoUsernames = extractCognitoUsernamesFromCognitoData(userCognitoData);

        for (const username of cognitoUsernames) {
            const command = new AdminDeleteUserCommand({
                UserPoolId: COGNITO_USER_POOL_ID,
                Username: username
            });
            try {
                await cognitoClient.send(command);
            } catch (e) {
                // Already gone (a retry after a partial delete): that's the outcome we want.
                if ((e as { name?: string })?.name !== "UserNotFoundException") throw e;
            }
        }
    } catch (e) {
        log.error({ err: e }, "In adminDeleteUser");
        throw new Error("Could not delete user in Cognito");
    }
}

/**
 * Retrieve public signing key for JWT verification
 */
async function getSigningKey(kid: string, jwksClientInstance: jwksClient.JwksClient): Promise<string> {
    try {
        return new Promise((resolve, reject) => {
            jwksClientInstance.getSigningKey(kid, (err, key) => {
                if (err) {
                    reject(err);
                } else {
                    const pubKey = key?.getPublicKey();
                    if (pubKey) resolve(pubKey);
                    else reject(new Error("Could not get public key"));
                }
            });
        });
    } catch (err) {
        log.error({ err }, "Error fetching signing key");
        throw new Error("Invalid token: Unable to retrieve signing key");
    }
}

/**
 * Check if token is still active (not revoked)
 */
async function isTokenActive(accessToken: string): Promise<boolean> {
    try {
        const command: GetUserCommand = new GetUserCommand({ AccessToken: accessToken });
        await cognitoClient.send(command);
        return true;
    } catch (error: any) {
        log.error({ err: error }, "Error in isTokenActive");
        return false;
    }
}

/**
 * Verify and validate Cognito access token
 */
export async function verifyCognitoAccessToken(
    token: string,
    userPoolId: string = COGNITO_USER_POOL_ID,
): Promise<jwt.JwtPayload> {
    const decoded = jwt.decode(token, { complete: true }) as {
        header: JwtHeader;
        payload: jwt.JwtPayload;
    } | null;

    if (!decoded) {
        throw new Error("Invalid JWT Token");
    }

    if (decoded.payload.token_use !== "access") {
        throw new Error("Not an access token");
    }

    const expectedIssuer = `https://cognito-idp.${appConstants.DEFAULT_REGION}.amazonaws.com/${userPoolId}`;
    if (decoded.payload.iss !== expectedIssuer) {
        throw new Error("Invalid token issuer");
    }

    // Access tokens carry the app client id in "client_id" (not "aud")
    if (decoded.payload.client_id !== COGNITO_USER_POOL_CLIENT_ID) {
        throw new Error("Token was issued for a different app client");
    }

    if (!decoded.header.kid) {
        throw new Error("Token has no key id");
    }

    // Always verify the signature (dev included) — the jwks endpoint is public and cached
    const publicKey: string = await getSigningKey(decoded.header.kid, jwksClientForPool(userPoolId));

    // jwt.verify also rejects expired tokens
    const verifiedToken = jwt.verify(token, publicKey, {
        algorithms: ["RS256"],
        issuer: expectedIssuer,
    }) as jwt.JwtPayload;

    // const active = await isTokenActive(accessToken);
    // if (!active) {
    //     throw new Error("Token has been revoked");
    // }

    return verifiedToken;
}

export async function isCognitoTokenValid(
    token: string,
    userPoolId: string = COGNITO_USER_POOL_ID
): Promise<boolean> {
    try {
        if (!token) {
            return false;
        }
        if (token.length === 0) {
            return false;
        }
        const verified: jwt.JwtPayload = await verifyCognitoAccessToken(token, userPoolId);
        return !!verified;
    } catch (err) {
        log.error({ err }, "Invalid token");
        return false;
    }
}

/*
* A user's attributes straight from the user pool (source of truth for email / email_verified).
* In this pool the username is the `sub`. Returns null if the user doesn't exist.
*/
export async function getCognitoUserAttributes(
    sub: string,
    userPoolId: string = COGNITO_USER_POOL_ID
): Promise<Record<string, string> | null> {
    try {
        const res = await cognitoClient.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: sub }));
        const attrs: Record<string, string> = {};
        for (const a of res.UserAttributes ?? []) {
            if (a.Name) attrs[a.Name] = a.Value ?? "";
        }
        return attrs;
    } catch (e) {
        if ((e as { name?: string })?.name === "UserNotFoundException") {
            return null;
        }
        throw e;
    }
}

/*
* AC: whether a login has two-step verification (authenticator app) on. The setting lives only in
* the user pool; false for a login that doesn't exist. Google logins never have it: Google does its own.
*/
export async function loginHasMfa(
    sub: string,
    userPoolId: string = COGNITO_USER_POOL_ID
): Promise<boolean> {
    try {
        const res = await cognitoClient.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: sub }));
        return (res.UserMFASettingList ?? []).includes("SOFTWARE_TOKEN_MFA");
    } catch (e) {
        if ((e as { name?: string })?.name === "UserNotFoundException") {
            return false;
        }
        throw e;
    }
}

/* AC: turns a login's two-step verification off (a lost phone), so the password alone signs in. */
export async function turnOffLoginMfa(
    sub: string,
    userPoolId: string = COGNITO_USER_POOL_ID
): Promise<void> {
    await cognitoClient.send(
        new AdminSetUserMFAPreferenceCommand({
            UserPoolId: userPoolId,
            Username: sub,
            SoftwareTokenMfaSettings: { Enabled: false, PreferredMfa: false },
        })
    );
}

/* W.1: a login in the user pool, as Admin › Users reads it. */
export interface PoolUser {
    sub: string;
    email: string;
    name: string;
    /** "Google", "Facebook"…; "" = email and password. */
    provider: string;
    status: string;
    enabled: boolean;
    createdAt: number;
}

function toPoolUser(u: UserType): PoolUser {
    const attrs: Record<string, string> = {};
    for (const a of u.Attributes ?? []) {
        if (a.Name) attrs[a.Name] = a.Value ?? "";
    }
    let provider = "";
    try {
        provider = String(JSON.parse(attrs["identities"] ?? "[]")[0]?.providerName ?? "");
    } catch {
        // unreadable identities: treat as an email login
    }
    return {
        sub: attrs["sub"] ?? u.Username ?? "",
        email: (attrs["email"] ?? "").trim().toLowerCase(),
        name: Object.values(namesFromCognito(attrs)).filter(Boolean).join(" "),
        provider,
        status: String(u.UserStatus ?? ""),
        enabled: u.Enabled !== false,
        createdAt: u.UserCreateDate?.getTime() ?? 0,
    };
}

/* W.1: every login in the pool (60 a page), also those who never confirmed their email. */
export async function listPoolUsers(userPoolId: string = COGNITO_USER_POOL_ID): Promise<PoolUser[]> {
    const out: PoolUser[] = [];
    let PaginationToken: string | undefined;
    do {
        const res = await cognitoClient.send(new ListUsersCommand({ UserPoolId: userPoolId, Limit: 60, PaginationToken }));
        out.push(...(res.Users ?? []).map(toPoolUser));
        PaginationToken = res.PaginationToken;
    } while (PaginationToken);
    return out;
}

/* W.1: the subs of Ceseelia's own admins. */
export async function listPoolAdminSubs(userPoolId: string = COGNITO_USER_POOL_ID): Promise<string[]> {
    const out: string[] = [];
    let NextToken: string | undefined;
    do {
        const res = await cognitoClient.send(
            new ListUsersInGroupCommand({ UserPoolId: userPoolId, GroupName: appConstants.COGNITO_GROUP_ADMINS, Limit: 60, NextToken })
        );
        out.push(...(res.Users ?? []).map((u) => toPoolUser(u).sub));
        NextToken = res.NextToken;
    } while (NextToken);
    return out;
}
