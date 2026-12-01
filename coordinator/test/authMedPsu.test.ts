import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import { AuthMedPsuError, type IAuthMedPsuConfig, authorizeUrl, newPkce, signedInUser } from '../src/authMedPsu.ts';

const CONFIG: IAuthMedPsuConfig = {
    baseUrl: 'https://auth.example/',
    clientId: 'client-1',
    loginPage: 'https://auth.example/auth/authorize',
    redirectUri: 'https://meet.example/coordinator/screen/sso/callback',
    scopes: 'profile',
    timeoutMs: 1000
};

/** A request AuthMedPSU received. */
interface IAsked {
    authorization: string | null;
    body?: string;
    method: string;
    url: string;
}

/**
 * A stand-in for AuthMedPSU's API.
 *
 * @param {Object} answers - What the token and UserInfo endpoints answer, by path.
 * @returns {Object} The fetch, and what it was asked.
 */
function fakeAuthMedPsu(answers: Record<string, { body: unknown; status?: number; }>) {
    const asked: IAsked[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);

        asked.push({
            authorization: new Headers(init?.headers).get('authorization'),
            body: init?.body?.toString(),
            method: init?.method ?? 'GET',
            url
        });

        const answer = answers[new URL(url).pathname];

        return answer
            ? new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 })
            : new Response('not found', { status: 404 });
    }) as typeof fetch;

    return { asked, fetchFn };
}

describe('signing in through AuthMedPSU', () => {
    it('sends the browser to the login page with the client, the redirect URI, the scope and an S256 challenge', () => {
        const { challenge, verifier } = newPkce();
        const url = new URL(authorizeUrl(CONFIG, challenge));

        assert.equal(`${url.origin}${url.pathname}`, CONFIG.loginPage);
        assert.deepEqual(Object.fromEntries(url.searchParams), {
            'client_id': 'client-1',
            'code_challenge': challenge,
            'code_challenge_method': 'S256',
            'redirect_uri': CONFIG.redirectUri,
            'response_type': 'code',
            scope: 'profile'
        });
        assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
        assert.ok(verifier.length >= 43);
    });

    it('trades the code and the verifier for the staff id and the name, as a public client', async () => {
        const { asked, fetchFn } = fakeAuthMedPsu({
            '/api/v2/auth/token': { body: { 'access_token': 'access-1', 'refresh_token': 'refresh-1' } },
            '/api/v2/auth/userinfo': { body: { cid: '1234567890123', name: 'สมชาย', sub: 12345, surname: 'ใจดี' } }
        });

        assert.deepEqual(await signedInUser(CONFIG, 'code-1', 'verifier-1', fetchFn), { id: '12345', name: 'สมชาย ใจดี' });

        const [ token, userinfo ] = asked;

        assert.equal(token.url, 'https://auth.example/api/v2/auth/token');
        assert.equal(token.method, 'POST');
        assert.deepEqual(Object.fromEntries(new URLSearchParams(token.body)), {
            'client_id': 'client-1',
            code: 'code-1',
            'code_verifier': 'verifier-1',
            'grant_type': 'authorization_code',
            'redirect_uri': CONFIG.redirectUri
        });
        assert.equal(token.authorization, null);
        assert.equal(userinfo.url, 'https://auth.example/api/v2/auth/userinfo');
        assert.equal(userinfo.authorization, 'Bearer access-1');
    });

    it('gives no staff id when UserInfo has none', async () => {
        const { fetchFn } = fakeAuthMedPsu({
            '/api/v2/auth/token': { body: { 'access_token': 'access-1' } },
            '/api/v2/auth/userinfo': { body: { name: 'Someone' } }
        });

        assert.deepEqual(await signedInUser(CONFIG, 'code-1', 'verifier-1', fetchFn), { name: 'Someone' });
    });

    it('fails with the status when AuthMedPSU refuses the code, and when it gives no access token', async () => {
        const refused = fakeAuthMedPsu({ '/api/v2/auth/token': { body: { error: 'invalid_grant' }, status: 400 } });
        const empty = fakeAuthMedPsu({ '/api/v2/auth/token': { body: {} } });

        await assert.rejects(signedInUser(CONFIG, 'code-1', 'verifier-1', refused.fetchFn),
            (error: unknown) => error instanceof AuthMedPsuError && error.status === 400);
        await assert.rejects(signedInUser(CONFIG, 'code-1', 'verifier-1', empty.fetchFn), AuthMedPsuError);
    });

    it('fails when AuthMedPSU cannot be reached', async () => {
        const down = (async () => {
            throw new TypeError('fetch failed');
        }) as typeof fetch;

        await assert.rejects(signedInUser(CONFIG, 'code-1', 'verifier-1', down),
            (error: unknown) => error instanceof AuthMedPsuError && error.status === undefined);
    });
});
