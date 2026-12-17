import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { runCoordinatorAccounts } from '../src/coordinatorAccounts.ts';
import { createAdminRoutes } from '../src/adminRoutes.ts';
import { layoutChangeEntry } from '../src/audit.ts';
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

    /** The service's clock: after everything the command line did at T0, one minute further at each call. */
    let clock: number;

    beforeEach(async () => {
        clock = T0.getTime() + (24 * 3600_000);
        store = new Store(mkdtempSync(join(tmpdir(), 'admin-')));

        const handle = createAdminRoutes({ now: () => new Date(clock += 60_000), sso: { accounts: store, sessionKey: KEY } });

        server = createServer((req, res) => {
            handle(req, res, req.headers.authorization?.replace('Bearer ', '')).catch(error => {
                res.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
                    .end(JSON.stringify({ error: error.message }));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        runCoordinatorAccounts(store, [ 'add', 'admin-1', 'ผู้ดูแล' ], T0);
        runCoordinatorAccounts(store, [ 'admin', 'admin-1' ], T0);
        runCoordinatorAccounts(store, [ 'add', 'plain-1' ], T0);
    });

    afterEach(() => {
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
                kind: 'account',
                target: 'new-1',
                who: 'command-line'
            },
            {
                action: 'add',
                after: { administrator: false, name: 'คนใหม่' },
                at: at(10).toISOString(),
                before: null,
                kind: 'account',
                target: 'new-1',
                who: 'command-line'
            }
        ]);
        assert.ok(entries.every(e => e.action));
    });

    describe('what History and the accounts read of the audit log', () => {
        /** Fills the log with staff's actions newer than anything the administrators did. */
        const flood = (count: number) => {
            for (let i = 0; i < count; i++) {
                store.addAudit({ at: new Date(clock + 1000 + i), encounterId: `e${i}`, issuer: 's', kind: 'call_next', outcome: 'ok' });
            }
        };

        it('lists the administrators\' changes however many staff actions came after them', async () => {
            flood(5200);

            const { entries } = await (await ask('/history', session('admin-1'))).json() as { entries: { target?: string; }[]; };

            assert.ok(entries.some(e => e.target === 'plain-1'), 'the account added at the start is still in History');
        });

        it('lists layout changes in History', async () => {
            store.addAudit(layoutChangeEntry({
                action: 'add', after: { data: {}, name: 'x' }, at: new Date(clock + 500), before: null, issuer: 'admin-1', target: 'center:c9', version: 2
            }));

            const { entries } = await (await ask('/history', session('admin-1'))).json() as { entries: { kind: string; }[]; };

            assert.ok(entries.some(e => e.kind === 'layout'));
        });

        it('still shows an account\'s last change and own history after many staff actions', async () => {
            flood(5200);

            const one = await (await ask('/accounts/plain-1', session('admin-1'))).json() as { history: unknown[]; lastChange?: unknown; };

            assert.equal(one.history.length, 1);
        });
    });

    it('answers a path that is not valid percent-encoding with 400, not a server error', async () => {
        for (const route of [ '/accounts/%E0%A4%A', '/roles/%E0%A4%A' ]) {
            const response = await ask(route, session('admin-1'));

            assert.equal(response.status, 400, route);
        }

        const held = await fetch(`${base}/admin/api/accounts/a/roles/%E0%A4%A`,
            { headers: { authorization: `Bearer ${session('admin-1')}` }, method: 'PUT' });

        assert.equal(held.status, 400);
    });

    describe('accounts', () => {
        /** Sends a change to the admin API as an administrator, unless told otherwise. */
        const send = (method: string, route: string, body?: unknown, token = session('admin-1')) =>
            fetch(`${base}/admin/api${route}`, {
                body: body === undefined ? undefined : JSON.stringify(body),
                headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                method
            });

        it('lists every account with its administrator flag, last sign-in and last change', async () => {
            store.noteCoordinatorSignIn('plain-1', undefined, new Date('2030-01-01T09:00:00Z'));

            const response = await ask('/accounts', session('admin-1'));

            assert.equal(response.status, 200);

            const { accounts } = await response.json() as { accounts: Record<string, unknown>[]; };
            const admin = accounts.find(a => a.staffId === 'admin-1');
            const plain = accounts.find(a => a.staffId === 'plain-1');

            assert.equal(accounts.length, 2);
            assert.equal(admin?.administrator, true);
            assert.equal(admin?.name, 'ผู้ดูแล');
            assert.equal(admin?.signedInAt, null);
            assert.deepEqual(admin?.roles, []);
            assert.deepEqual(admin?.lastChange, { action: 'admin', at: T0.toISOString(), who: 'command-line' });
            assert.equal(plain?.administrator, false);
            assert.equal(plain?.signedInAt, '2030-01-01T09:00:00.000Z');
        });

        it('refuses a plain coordinator and the hospital issuer\'s token', async () => {
            assert.equal((await send('GET', '/accounts', undefined, session('plain-1'))).status, 403);
            assert.equal((await send('POST', '/accounts', { staffId: 'x1' }, session('plain-1'))).status, 403);
            assert.equal((await send('DELETE', '/accounts/plain-1', undefined, 'garbage')).status, 403);
        });

        it('adds an account, audited as the administrator who added it, and shows it in History', async () => {
            const response = await send('POST', '/accounts', { name: ' คนใหม่ ', staffId: ' new-1 ' });

            assert.equal(response.status, 201);
            assert.equal(store.coordinatorAccount('new-1')?.name, 'คนใหม่');
            assert.equal(store.coordinatorAccount('new-1')?.administrator, undefined);

            const { entries } = await (await ask('/history', session('admin-1'))).json() as { entries: Record<string, unknown>[]; };

            assert.deepEqual(entries[0], {
                action: 'add',
                after: { administrator: false, name: 'คนใหม่' },
                at: entries[0]?.at,
                before: null,
                kind: 'account',
                target: 'new-1',
                who: 'admin-1'
            });
        });

        it('adds an administrator in one request, as two audited changes', async () => {
            assert.equal((await send('POST', '/accounts', { administrator: true, staffId: 'new-2' })).status, 201);
            assert.equal(store.coordinatorAccount('new-2')?.administrator, true);

            const { entries } = await (await ask('/history', session('admin-1'))).json() as { entries: { action: string; }[]; };

            assert.deepEqual(entries.slice(0, 2).map(e => e.action), [ 'admin', 'add' ]);
        });

        it('refuses a malformed staff id, and one that has an account, with the reason', async () => {
            for (const staffId of [ '', '  ', 'has space', 'a/b', '-lead', 'x'.repeat(65), 5, undefined ]) {
                const response = await send('POST', '/accounts', { staffId });

                assert.equal(response.status, 400, String(staffId));
                assert.deepEqual(await response.json(), { error: 'malformed_staff_id' });
            }

            const taken = await send('POST', '/accounts', { staffId: 'plain-1' });

            assert.equal(taken.status, 409);
            assert.deepEqual(await taken.json(), { error: 'account_exists' });
            assert.equal(store.coordinatorAccounts().length, 2);
        });

        it('gives one account with its own history, and says whether it is the last administrator', async () => {
            await send('PATCH', '/accounts/plain-1', { administrator: true });

            const plain = await (await ask('/accounts/plain-1', session('admin-1'))).json() as Record<string, unknown>;

            assert.equal(plain.lastAdministrator, false);
            assert.deepEqual((plain.history as { action: string; }[]).map(h => h.action), [ 'admin', 'add' ]);

            await send('PATCH', '/accounts/plain-1', { administrator: false });

            const alone = await (await ask('/accounts/admin-1', session('admin-1'))).json() as Record<string, unknown>;

            assert.equal(alone.lastAdministrator, true);
            assert.equal((await ask('/accounts/nobody', session('admin-1'))).status, 404);
        });

        it('switches the administrator flag at once, one audited entry with before and after', async () => {
            const token = session('plain-1');

            assert.equal((await ask('/me', token)).status, 403);

            const on = await send('PATCH', '/accounts/plain-1', { administrator: true });

            assert.equal(on.status, 200);
            assert.equal((await on.json() as { administrator: boolean; }).administrator, true);
            assert.equal((await ask('/me', token)).status, 200);

            // Switching to what it already is changes and audits nothing.
            const before = store.audit(100).length;

            await send('PATCH', '/accounts/plain-1', { administrator: true });
            assert.equal(store.audit(100).length, before);

            await send('PATCH', '/accounts/plain-1', { administrator: false });
            assert.equal((await ask('/me', token)).status, 403);

            const [ latest ] = store.audit(1);

            assert.equal(latest?.action, 'unadmin');
            assert.equal(latest?.issuer, 'admin-1');
            assert.deepEqual(latest?.before, { administrator: true });
            assert.deepEqual(latest?.after, { administrator: false });
        });

        it('refuses a malformed switch and an unknown account', async () => {
            assert.equal((await send('PATCH', '/accounts/plain-1', { administrator: 'yes' })).status, 400);
            assert.equal((await send('PATCH', '/accounts/nobody', { administrator: true })).status, 404);
            assert.equal((await send('DELETE', '/accounts/nobody')).status, 404);
        });

        it('refuses to leave no administrator: turning the last one off, or removing the account', async () => {
            for (const attempt of [
                () => send('PATCH', '/accounts/admin-1', { administrator: false }),
                () => send('DELETE', '/accounts/admin-1')
            ]) {
                const response = await attempt();

                assert.equal(response.status, 409);
                assert.deepEqual(await response.json(), { error: 'last_administrator' });
            }
            assert.equal(store.coordinatorAccount('admin-1')?.administrator, true);
        });

        it('lets the last administrator rule go once there is another', async () => {
            await send('PATCH', '/accounts/plain-1', { administrator: true });
            assert.equal((await send('PATCH', '/accounts/admin-1', { administrator: false })).status, 200);

            // plain-1 is the last one now.
            const refused = await send('DELETE', '/accounts/plain-1', undefined, session('plain-1'));

            assert.equal(refused.status, 409);
        });

        it('removes an account, audited, and shuts its session out at its next request', async () => {
            const token = session('plain-1');

            assert.equal((await send('DELETE', '/accounts/plain-1')).status, 204);
            assert.equal(store.coordinatorAccount('plain-1'), undefined);
            assert.equal((await ask('/me', token)).status, 403);

            const [ latest ] = store.audit(1);

            assert.equal(latest?.action, 'remove');
            assert.equal(latest?.issuer, 'admin-1');
            assert.deepEqual(latest?.before, { administrator: false });
            assert.equal(latest?.after, null);
        });
    });

    it('answers 404 to a route it does not have', async () => {
        assert.equal((await ask('/nothing', session('admin-1'))).status, 404);
    });
});
