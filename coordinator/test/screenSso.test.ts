import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import type { CoordinatorService } from '../src/coordinatorService.ts';
import { HttpError } from '../src/http.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import type { ICoordinatorAuth } from '../src/screenAuth.ts';
import { type IScreenSso, createScreenRoutes } from '../src/screenRoutes.ts';
import { sessionKeyFrom, signSession } from '../src/screenSession.ts';
import { Store } from '../src/store.ts';

import { ANY_ROLE } from './coordinatorAccess.ts';

const REDIRECT_URI = 'https://meet.example/coordinator/screen/sso/callback';
const KEY = sessionKeyFrom('api-secret');

/** What the stand-in AuthMedPSU answers next. */
let provider: { status: number; userinfo: Record<string, unknown>; } = { status: 200, userinfo: {} };

/** The verifier the stand-in AuthMedPSU was given with the last code. */
let tradedVerifier: string | undefined;

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;

    if (path === '/api/v2/auth/token') {
        tradedVerifier = new URLSearchParams(init?.body?.toString()).get('code_verifier') ?? undefined;

        return new Response(JSON.stringify({ 'access_token': 'access-1' }), { status: provider.status });
    }

    return new Response(JSON.stringify(provider.userinfo), { status: 200 });
}) as typeof fetch;

/**
 * Serves the screen's routes, with what the coordinator service's API passes them.
 *
 * @param {Object} options - What to sign in with.
 * @returns {Promise<Object>} The server and its base URL.
 */
async function serve(options: { screen?: ICoordinatorAuth; sso?: IScreenSso; }): Promise<{ base: string; server: Server; }> {
    const handle = createScreenRoutes({
        // Past the sign-in, every route answers 204, so that a test sees who got through.
        act: async (_req, res, _path, issuer) => {
            res.writeHead(204, { 'x-issuer': issuer }).end();

            return true;
        },
        service: {} as CoordinatorService,
        ...options
    });
    const server = createServer((req, res) => {
        const [ scheme, token ] = (req.headers.authorization ?? '').split(' ');

        handle(req, res, scheme === 'Bearer' ? token : undefined).catch(error => {
            res.writeHead(error instanceof HttpError ? error.status : 500).end();
        });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

describe('signing a coordinator in through AuthMedPSU', () => {
    let store: Store;
    let base: string;
    let server: Server;

    /**
     * Goes to AuthMedPSU from the screen, and comes back with a code.
     *
     * @param {string} query - What AuthMedPSU sends back.
     * @param {boolean} withCookie - Whether the browser still has the verifier's cookie.
     * @returns {Promise<Response>} The callback's answer.
     */
    async function signIn(query = '?code=code-1', withCookie = true): Promise<Response> {
        const out = await fetch(`${base}/screen/sso`, { redirect: 'manual' });
        const cookie = (out.headers.get('set-cookie') ?? '').split(';')[0];

        return fetch(`${base}/screen/sso/callback${query}`, { headers: withCookie ? { cookie } : {}, redirect: 'manual' });
    }

    before(async () => {
        store = new Store(mkdtempSync(join(tmpdir(), 'sso-')));
        ({ base, server } = await serve({
            sso: {
                accounts: store,
                authMedPsu: {
                    baseUrl: 'https://auth.example',
                    clientId: 'client-1',
                    loginPage: 'https://auth.example/auth/authorize',
                    redirectUri: REDIRECT_URI,
                    scopes: 'profile',
                    timeoutMs: 1000
                },
                fetch: fakeFetch,
                sessionKey: KEY,
                sessionTtlMs: 12 * 60 * 60 * 1000
            }
        }));
    });

    beforeEach(() => {
        for (const account of store.coordinatorAccounts()) {
            store.removeCoordinatorAccount(account.staffId);
        }
        store.addCoordinatorAccount({ addedAt: new Date(), name: 'Name From The List', staffId: '12345' });
        store.addCoordinatorRole(ANY_ROLE);
        store.grantRole('12345', ANY_ROLE.id);
        provider = { status: 200, userinfo: { name: 'สมชาย', sub: '12345', surname: 'ใจดี' } };
        tradedVerifier = undefined;
    });

    after(() => {
        server.close();
        store.close();
    });

    it('says the page offers the single sign-on, and not the token without the hospital issuer', async () => {
        assert.deepEqual(await (await fetch(`${base}/screen/sign-in`)).json(), { sso: true, token: false });
    });

    it('serves the page without the hospital issuer', async () => {
        assert.equal((await fetch(`${base}/screen`)).status, 200);
    });

    it('sends the browser to AuthMedPSU, and keeps the verifier in a cookie only the callback gets', async () => {
        const response = await fetch(`${base}/screen/sso`, { redirect: 'manual' });
        const location = new URL(response.headers.get('location') ?? '');
        const cookie = response.headers.get('set-cookie') ?? '';

        assert.equal(response.status, 302);
        assert.equal(`${location.origin}${location.pathname}`, 'https://auth.example/auth/authorize');
        assert.equal(location.searchParams.get('redirect_uri'), REDIRECT_URI);
        assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
        assert.match(cookie, /^coordinator_sso_verifier=[\w-]{43,};/u);
        assert.match(cookie, /Path=\/coordinator\/screen\/sso\/callback/u);
        assert.match(cookie, /HttpOnly/u);
        assert.match(cookie, /SameSite=Lax/u);
        assert.match(cookie, /Secure/u);
    });

    it('trades the code with the verifier, and sends the coordinator to the screen with a session token', async () => {
        const out = await fetch(`${base}/screen/sso`, { redirect: 'manual' });
        const cookie = (out.headers.get('set-cookie') ?? '').split(';')[0];
        const back = await fetch(`${base}/screen/sso/callback?code=code-1`, { headers: { cookie }, redirect: 'manual' });
        const location = back.headers.get('location') ?? '';

        assert.equal(back.status, 302);
        assert.equal(tradedVerifier, cookie.split('=')[1]);
        assert.match(location, /^\.\.\/\.\.\/screen#jwt=[\w-]+\.[\w-]+\.[\w-]+$/u);
        assert.match(back.headers.get('set-cookie') ?? '', /Max-Age=0/u);
        assert.ok(store.coordinatorAccount('12345')?.signedInAt);
        assert.equal(store.coordinatorAccount('12345')?.name, 'สมชาย ใจดี');

        // Behind the proxy, the relative address leads back to the screen under the prefix.
        assert.equal(new URL(location, REDIRECT_URI).pathname, '/coordinator/screen');

        // The token names the account and no role: it opens nothing until a role is chosen (ADR 0030).
        const token = location.split('#jwt=')[1];
        const api = await fetch(`${base}/screen/api/anything`, { headers: { authorization: `Bearer ${token}` } });

        assert.equal(api.status, 403);
        assert.deepEqual(await api.json(), { error: 'no_role_chosen' });

        const chosen = await (await fetch(`${base}/screen/api/role`, {
            body: JSON.stringify({ role: ANY_ROLE.id }),
            headers: { authorization: `Bearer ${token}` },
            method: 'POST'
        })).json() as { token: string; };
        const opened = await fetch(`${base}/screen/api/anything`, { headers: { authorization: `Bearer ${chosen.token}` } });

        assert.equal(opened.status, 204);
        assert.equal(opened.headers.get('x-issuer'), '12345');
    });

    it('refuses a staff member with no coordinator account, and makes none', async () => {
        provider.userinfo = { name: 'Someone', sub: '77777' };

        assert.equal((await signIn()).headers.get('location'), '../../screen#sso_error=not_a_coordinator');
        assert.equal(store.coordinatorAccount('77777'), undefined);
    });

    it('says why when the coordinator cancelled, took too long, or AuthMedPSU failed or named nobody', async () => {
        assert.equal((await signIn('?error=access_denied')).headers.get('location'), '../../screen#sso_error=cancelled');
        assert.equal((await signIn('?code=code-1', false)).headers.get('location'), '../../screen#sso_error=sign_in_expired');

        provider.status = 400;
        assert.equal((await signIn()).headers.get('location'), '../../screen#sso_error=sso_failed');

        provider = { status: 200, userinfo: { name: 'Nobody' } };
        assert.equal((await signIn()).headers.get('location'), '../../screen#sso_error=no_identity');
    });

    it('shuts a session out once its account is removed', async () => {
        const token = signSession({ id: '12345', role: ANY_ROLE.id }, KEY, 60_000);
        const ask = () => fetch(`${base}/screen/api/anything`, { headers: { authorization: `Bearer ${token}` } });

        assert.equal((await ask()).status, 204);
        store.removeCoordinatorAccount('12345');

        const refused = await ask();

        assert.equal(refused.status, 403);
        assert.deepEqual(await refused.json(), { error: 'not_a_coordinator' });
    });

    it('refuses a session token signed with another key, and the hospital issuer\'s tokens without the issuer', async () => {
        const forged = signSession({ id: '12345' }, sessionKeyFrom('other'), 60_000);
        const rs256 = `${Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'hospital/key' })).toString('base64url')}.e30.x`;
        const ask = (token: string) => fetch(`${base}/screen/api/anything`, { headers: { authorization: `Bearer ${token}` } });

        assert.deepEqual(await (await ask(forged)).json(), { error: 'bad_signature' });
        assert.deepEqual(await (await ask(rs256)).json(), { error: 'unsupported_algorithm' });
    });
});

describe('the coordinator screen without AuthMedPSU', () => {
    let base: string;
    let server: Server;

    before(async () => {
        ({ base, server } = await serve({
            screen: {
                acceptedAudiences: [],
                acceptedIssuers: [],
                keyFor: async () => undefined,
                marker: parseRoleMarker('user.hospital_role=coordinator', 'X') as never
            }
        }));
    });

    after(() => {
        server.close();
    });

    it('offers only the token, and has no single sign-on', async () => {
        assert.deepEqual(await (await fetch(`${base}/screen/sign-in`)).json(), { sso: false, token: true });
        assert.equal((await fetch(`${base}/screen/sso`, { redirect: 'manual' })).status, 404);
        assert.equal((await fetch(`${base}/screen/sso/callback?code=x`, { redirect: 'manual' })).status, 404);
    });

    it('does not take a session token for the hospital issuer\'s', async () => {
        const token = signSession({ id: '12345' }, KEY, 60_000);
        const response = await fetch(`${base}/screen/api/anything`, { headers: { authorization: `Bearer ${token}` } });

        assert.equal(response.status, 403);
    });
});

describe('the coordinator screen with neither way in', () => {
    it('is not there', async () => {
        const { base, server } = await serve({});

        try {
            assert.equal((await fetch(`${base}/screen`)).status, 404);
            assert.equal((await fetch(`${base}/screen/sign-in`)).status, 404);
        } finally {
            server.close();
        }
    });
});
