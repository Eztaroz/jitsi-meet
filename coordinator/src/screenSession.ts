/**
 * The coordinator screen's own session token, which the service gives a coordinator who signed in through AuthMedPSU
 * (ADR 0022). The screen keeps it, and sends it, like a token from the hospital's issuer: as a bearer token.
 *
 * It is an HS256 JWT that only this service signs and reads, with a key of its own: AuthMedPSU's tokens are for
 * AuthMedPSU, and the hospital issuer's key is not this service's to hold. It says who signed in and until when; whether
 * that person is still a coordinator is asked of the database at every request, so removing one takes effect at once.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { SignInError } from './screenAuth.ts';

/** The key id that tells a session token from the hospital issuer's tokens, which are RS256. */
const SESSION_KID = 'coordinator-screen-session';

/** Who a session token is of. */
export interface IScreenSession {

    /** The staff id AuthMedPSU gave. */
    id: string;
    name?: string;

    /**
     * The role the coordinator chose after signing in (ADR 0030); none for the token a sign-in gives, which only says who
     * someone is.
     */
    role?: string;
}

/** A session token as read back: whose, in what role, and until when. */
export interface IVerifiedSession extends IScreenSession {

    /** When it expires, in seconds since the epoch. */
    exp: number;
}

/**
 * Derives the session key from the API secret, for a deployment that sets none of its own.
 *
 * @param {string} apiSecret - The shared bearer secret.
 * @returns {Buffer}
 */
export function sessionKeyFrom(apiSecret: string): Buffer {
    return createHmac('sha256', apiSecret).update('coordinator screen session').digest();
}

/**
 * Signs a session token.
 *
 * @param {IScreenSession} session - Who signed in.
 * @param {Buffer|string} key - The session key.
 * @param {number} ttlMs - How long it lasts.
 * @param {Date} now - When.
 * @param {number} [expiresAt] - When it expires, in seconds since the epoch, instead of `ttlMs` from now: choosing a role
 * keeps the exp of the token it came from, so that switching never lengthens the session.
 * @returns {string}
 */
export function signSession(session: IScreenSession, key: Buffer | string, ttlMs: number, now = new Date(), expiresAt?: number): string {
    const seconds = Math.floor(now.getTime() / 1000);
    const input = `${Buffer.from(JSON.stringify({ alg: 'HS256', kid: SESSION_KID, typ: 'JWT' })).toString('base64url')}.${
        Buffer.from(JSON.stringify({
            exp: expiresAt ?? seconds + Math.floor(ttlMs / 1000),
            iat: seconds,
            ...session.name ? { name: session.name } : {},
            ...session.role ? { role: session.role } : {},
            sub: session.id
        })).toString('base64url')}`;

    return `${input}.${createHmac('sha256', key).update(input).digest('base64url')}`;
}

/**
 * Decodes a part of a token.
 *
 * @param {string} part - The base64url text.
 * @returns {Object|undefined} Undefined when it is not a JSON object.
 */
function decode(part: string): Record<string, unknown> | undefined {
    try {
        const json: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

        return typeof json === 'object' && json !== null && !Array.isArray(json) ? json as Record<string, unknown> : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Whether a token is meant to be a session token, by its header alone: it may still be forged or expired.
 *
 * @param {string} token - The token.
 * @returns {boolean}
 */
export function isSessionToken(token: string): boolean {
    return decode(token.split('.')[0] ?? '')?.kid === SESSION_KID;
}

/**
 * Checks a session token and says whose it is.
 *
 * @param {string} token - The token.
 * @param {Buffer|string} key - The session key.
 * @param {Date} now - When.
 * @returns {IVerifiedSession}
 * @throws {SignInError} When it is not a good session token, or has expired.
 */
export function verifySession(token: string, key: Buffer | string, now = new Date()): IVerifiedSession {
    const parts = token.split('.');

    if (parts.length !== 3) {
        throw new SignInError('malformed');
    }

    const header = decode(parts[0]);
    const claims = decode(parts[1]);

    if (!header || !claims) {
        throw new SignInError('malformed');
    }
    if (header.alg !== 'HS256' || header.kid !== SESSION_KID) {
        throw new SignInError('unsupported_algorithm');
    }

    const expected = createHmac('sha256', key).update(`${parts[0]}.${parts[1]}`).digest();
    const given = Buffer.from(parts[2], 'base64url');

    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        throw new SignInError('bad_signature');
    }
    if (typeof claims.exp !== 'number' || claims.exp <= now.getTime() / 1000) {
        throw new SignInError('expired');
    }
    if (typeof claims.sub !== 'string' || !claims.sub) {
        throw new SignInError('no_identity');
    }

    return {
        exp: claims.exp,
        id: claims.sub,
        ...typeof claims.name === 'string' && claims.name ? { name: claims.name } : {},
        ...typeof claims.role === 'string' && claims.role ? { role: claims.role } : {}
    };
}
