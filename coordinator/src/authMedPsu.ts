/**
 * Signing a coordinator in through AuthMedPSU, the faculty's single sign-on, the way the online appointment system signs
 * its staff in (ADR 0022): OAuth 2.0 authorization code with PKCE, as a public client with no secret, scope `profile`,
 * and who signed in read from UserInfo.
 *
 * Not full OpenID Connect: AuthMedPSU answers 503 to any token request with scope `openid` until it has a vault for its
 * signing key, so there is no ID token to verify. UserInfo, asked with the access token, says who it is.
 *
 * AuthMedPSU sends no `state` back to the redirect URI, so none is sent: PKCE is what keeps a code from another browser
 * out (RFC 9700 §2.1). Never turn PKCE off.
 */
import { createHash, randomBytes } from 'node:crypto';

/** Where AuthMedPSU is, and this client as it is registered there. */
export interface IAuthMedPsuConfig {

    /** The API's base URL: the token and UserInfo endpoints are under `<base>/api/v2/auth/`. */
    baseUrl: string;
    clientId: string;

    /** The login page the browser is sent to; a different path from the API, and different in dev and prod. */
    loginPage: string;

    /** Exactly as registered with AuthMedPSU, to the letter: the screen's `/screen/sso/callback` behind the proxy. */
    redirectUri: string;
    scopes: string;

    /** How long to wait for each of AuthMedPSU's answers. */
    timeoutMs: number;
}

/** Who AuthMedPSU says signed in. */
export interface IAuthMedPsuUser {

    /** The staff id (`sub`); missing when UserInfo has none. */
    id?: string;

    /** First name and surname, as the faculty's HR has them. */
    name?: string;
}

/** AuthMedPSU could not be asked, or refused. */
export class AuthMedPsuError extends Error {

    /** The HTTP status it answered with; none when it could not be reached. */
    readonly status?: number;

    /**
     * An answer that signs nobody in.
     *
     * @param {string} message - What failed, without the provider's body: it may hold internal details.
     * @param {number} status - The HTTP status, if there was an answer.
     */
    constructor(message: string, status?: number) {
        super(message);
        this.status = status;
    }
}

/**
 * Makes a PKCE verifier and its S256 challenge (RFC 7636).
 *
 * @returns {Object}
 */
export function newPkce(): { challenge: string; verifier: string; } {
    const verifier = randomBytes(32).toString('base64url');

    return { challenge: createHash('sha256').update(verifier).digest('base64url'), verifier };
}

/**
 * The address of AuthMedPSU's login page that comes back to the redirect URI with a code.
 *
 * @param {IAuthMedPsuConfig} config - The provider and the client.
 * @param {string} challenge - The PKCE challenge.
 * @returns {string}
 */
export function authorizeUrl(config: IAuthMedPsuConfig, challenge: string): string {
    const url = new URL(config.loginPage);

    url.search = new URLSearchParams({
        'client_id': config.clientId,
        'code_challenge': challenge,
        'code_challenge_method': 'S256',
        'redirect_uri': config.redirectUri,
        'response_type': 'code',
        scope: config.scopes
    }).toString();

    return url.toString();
}

/**
 * Asks AuthMedPSU and reads its JSON answer.
 *
 * @param {string} url - Where.
 * @param {RequestInit} init - The request.
 * @param {IAuthMedPsuConfig} config - For the timeout.
 * @param {Function} fetchFn - The fetch to use.
 * @returns {Promise<Record<string, unknown>>}
 * @throws {AuthMedPsuError} When it cannot be reached, refuses, or does not answer JSON.
 */
async function ask(url: string, init: RequestInit, config: IAuthMedPsuConfig, fetchFn: typeof fetch): Promise<Record<string, unknown>> {
    let response: Response;

    try {
        response = await fetchFn(url, { ...init, signal: AbortSignal.timeout(config.timeoutMs) });
    } catch {
        throw new AuthMedPsuError('could not reach AuthMedPSU');
    }
    if (!response.ok) {
        throw new AuthMedPsuError(`AuthMedPSU answered ${response.status}`, response.status);
    }

    const body: unknown = await response.json().catch(() => undefined);

    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new AuthMedPsuError('AuthMedPSU did not answer JSON', response.status);
    }

    return body as Record<string, unknown>;
}

/**
 * Trades the code that came back to the redirect URI for who signed in.
 *
 * Only the staff id and the name are kept from UserInfo. It holds some 45 fields of a staff member's HR record, the
 * citizen id among them: none of the others is logged or stored (PDPA). The refresh token is thrown away.
 *
 * @param {IAuthMedPsuConfig} config - The provider and the client.
 * @param {string} code - The code.
 * @param {string} verifier - The PKCE verifier of the challenge the code was issued for.
 * @param {Function} fetchFn - The fetch to use; tests bring their own.
 * @returns {Promise<IAuthMedPsuUser>}
 * @throws {AuthMedPsuError} When AuthMedPSU cannot be reached or refuses.
 */
export async function signedInUser(config: IAuthMedPsuConfig, code: string, verifier: string,
        fetchFn: typeof fetch = fetch): Promise<IAuthMedPsuUser> {
    const api = config.baseUrl.replace(/\/+$/u, '');

    // A public client: no secret and no Authorization header (token_endpoint_auth_methods_supported: ["none"]).
    const tokens = await ask(`${api}/api/v2/auth/token`, {
        body: new URLSearchParams({
            'client_id': config.clientId,
            code,
            'code_verifier': verifier,
            'grant_type': 'authorization_code',
            'redirect_uri': config.redirectUri
        }),
        headers: { accept: 'application/json' },
        method: 'POST'
    }, config, fetchFn);

    if (typeof tokens.access_token !== 'string' || !tokens.access_token) {
        throw new AuthMedPsuError('AuthMedPSU gave no access token');
    }

    const info = await ask(`${api}/api/v2/auth/userinfo`, {
        headers: { accept: 'application/json', authorization: `Bearer ${tokens.access_token}` }
    }, config, fetchFn);
    const sub = info.sub ?? info.uid;
    const id = typeof sub === 'string' || typeof sub === 'number' ? String(sub).trim() : '';
    const name = [ info.name, info.surname ].filter(part => typeof part === 'string' && part.trim())
        .map(part => (part as string).trim())
        .join(' ');

    return { ...id ? { id } : {}, ...name ? { name } : {} };
}
