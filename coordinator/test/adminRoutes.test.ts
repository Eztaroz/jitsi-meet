import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import { runCoordinatorAccounts } from '../src/coordinatorAccounts.ts';
import { createAdminRoutes } from '../src/adminRoutes.ts';
import { HttpError } from '../src/http.ts';
import { signToken } from '../src/jwt.ts';
import { sessionKeyFrom, signSession } from '../src/screenSession.ts';
import { Store } from '../src/store.ts';

const KEY = sessionKeyFrom('api-secret');
const T0 = new Date('2030-01-01T08:00:00Z');

describe('the admin page and its API', () => {
    let store: Store;
    let base: string;
    let server: Server;

    /** A session token of an account, as the screen's sign-in gives it. */
    const session = (id: string, ttlMs = 3600_000) => signSession({ id, name: `name of ${id}` }, KEY, ttlMs);

    /** Asks the admin API, with a token unless told not to. */
    const ask = (route: string, token?: string) =>
        fetch(`${base}/admin/api${route}`, token ? { headers: { authorization: `Bearer ${token}` } } : {});

    before(async () => {
        store = new Store(mkdtempSync(join(tmpdir(), 'admin-')));

        const handle = createAdminRoutes({ sso: { accounts: store, sessionKey: KEY } });

        server = createServer((req, res) => {
            handle(req, res, req.headers.authorization?.replace('Bearer ', '')).catch(error => {
                res.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
                    .end(JSON.stringify({ error: error.message }));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    beforeEach(() => {
        for (const account of store.coordinatorAccounts()) {
            store.removeCoordinatorAccount(account.staffId);
        }
        runCoordinatorAccounts(store, [ 'add', 'admin-1', 'ผู้ดูแล' ], T0);
        runCoordinatorAccounts(store, [ 'admin', 'admin-1' ], T0);
        runCoordinatorAccounts(store, [ 'add', 'plain-1' ], T0);
    });

    after(() => {
        server.close();
        store.close();
    });

    it('serves its page and files to anyone, as the screen does: they are only a frame', async () => {
        const page = await fetch(`${base}/admin`);

        assert.equal(page.status, 200);
        assert.match(page.headers.get('content-type') ?? '', /text\/html/u);
        assert.match(await page.text(), /History|ประวัติ/u);
        assert.equal((await fetch(`${base}/admin/admin.js`)).status, 200);
        assert.equal((await fetch(`${base}/admin/admin.css`)).status, 200);
    });

    it('asks for a token before anything', async () => {
        assert.equal((await ask('/me')).status, 401);
    });

    it('answers an administrator who they are', async () => {
        const response = await ask('/me', session('admin-1'));

        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { id: 'admin-1', name: 'name of admin-1' });
    });

    it('refuses an account that is not an administrator', async () => {
        const response = await ask('/me', session('plain-1'));

        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { error: 'not_an_administrator' });
    });

    it('refuses a session of someone with no account', async () => {
        const response = await ask('/me', session('stranger'));

        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { error: 'not_an_administrator' });
    });

    it('refuses the hospital issuer\'s token, even for an administrator\'s staff id', async () => {
        const { privateKey } = generateKeyPairSync('rsa', {
            modulusLength: 2048,
            privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
            publicKeyEncoding: { format: 'pem', type: 'spki' }
        });
        const now = Math.floor(Date.now() / 1000);
        const issuer = signToken({
            claims: {
                aud: 'jitsi',
                context: { user: { hospital_role: 'coordinator', id: 'admin-1' } },
                exp: now + 3600,
                iss: 'chat',
                nbf: now - 60,
                sub: 'meet.jitsi'
            },
            kid: 'hospital/key',
            privateKey
        });

        for (const route of [ '/me', '/history' ]) {
            const response = await ask(route, issuer);

            assert.equal(response.status, 403);
            assert.deepEqual(await response.json(), { error: 'not_an_administrator' });
        }
        assert.equal((await ask('/me', 'garbage')).status, 403);
    });

    it('refuses an expired or forged session by saying so', async () => {
        const expired = await ask('/me', session('admin-1', -1000));

        assert.equal(expired.status, 403);
        assert.deepEqual(await expired.json(), { error: 'expired' });

        const forged = await ask('/me', signSession({ id: 'admin-1' }, 'another key', 3600_000));

        assert.deepEqual(await forged.json(), { error: 'bad_signature' });
    });

    it('asks the database at every request, so that taking the flag away refuses the next one', async () => {
        const token = session('admin-1');

        assert.equal((await ask('/history', token)).status, 200);
        runCoordinatorAccounts(store, [ 'unadmin', 'admin-1' ], T0);
        assert.equal((await ask('/history', token)).status, 403);
        runCoordinatorAccounts(store, [ 'admin', 'admin-1' ], T0);
        assert.equal((await ask('/history', token)).status, 200);
        runCoordinatorAccounts(store, [ 'remove', 'admin-1' ], T0);
        assert.equal((await ask('/history', token)).status, 403);
    });

    it('lists the command line\'s changes in History, newest first, with when, who, what, before and after', async () => {
        const at = (minutes: number) => new Date(T0.getTime() + (minutes * 60_000));

        runCoordinatorAccounts(store, [ 'add', 'new-1', 'คนใหม่' ], at(10));
        runCoordinatorAccounts(store, [ 'admin', 'new-1' ], at(11));

        // Not the administrators' and the command line's changes: another kind of entry is not listed.
        store.addAudit({ at: at(12), encounterId: 'e1', issuer: 'system', kind: 'stage', outcome: 'ok', to: 'done' });

        const response = await ask('/history', session('admin-1'));

        assert.equal(response.status, 200);

        const { entries } = await response.json() as { entries: Record<string, unknown>[]; };

        assert.deepEqual(entries.slice(0, 2), [
            {
                action: 'admin',
                after: { administrator: true, name: 'คนใหม่' },
                at: at(11).toISOString(),
                before: { administrator: false, name: 'คนใหม่' },
                target: 'new-1',
                who: 'command-line'
            },
            {
                action: 'add',
                after: { administrator: false, name: 'คนใหม่' },
                at: at(10).toISOString(),
                before: null,
                target: 'new-1',
                who: 'command-line'
            }
        ]);
        assert.ok(entries.every(e => e.action));
    });

    it('answers 404 to a route it does not have', async () => {
        assert.equal((await ask('/nothing', session('admin-1'))).status, 404);
    });
});
