import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createApi } from '../src/api.ts';
import type { CoordinatorService } from '../src/coordinatorService.ts';
import { signToken } from '../src/jwt.ts';
import type { ILayoutSource } from '../src/layout.ts';
import type { Prosody } from '../src/prosody.ts';
import type { RecorderBot } from '../src/recorderBot.ts';
import { ALL_ROLE_NAME, type ICoordinatorRole } from '../src/roles.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import { signSession, verifySession } from '../src/screenSession.ts';
import { Store } from '../src/store.ts';

import { SESSION_KEY, SESSION_TTL_MS, sessionsOver } from './coordinatorAccess.ts';
import { newCoordinatorService } from './serviceOver.ts';

const pair = () => generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' }
});
const hospital = pair();
const own = pair();

const stagesOf = (...ids: string[]) => ids.map(id => ({ id, name: id.toUpperCase() }));

const LAYOUT: ILayoutSource = {
    centers: [
        { clinics: [ { id: 'med' } ], id: 'c1', pathways: [ { id: 'short', stages: stagesOf('waiting', 'intake', 'done') } ], stations: [] },
        { id: 'c2', stations: [] }
    ]
};

const NURSES: ICoordinatorRole = {
    acting: { centers: [ 'c1' ], stages: [ 'waiting', 'intake' ] },
    id: 'nurses',
    name: 'Intake nurses',
    viewing: { centers: [ 'c1' ], stages: [ 'waiting', 'intake' ] }
};

interface IResult {
    body: any;
    status: number;
}

describe('coordinator roles, chosen after sign-in', () => {
    let base: string;
    let server: Server;
    let service: CoordinatorService;
    let store: Store;

    /** Starts the service and its API over the store, as a restart would. */
    function start(): void {
        service = newCoordinatorService({
            auditKey: 'audit-key',
            layout: LAYOUT,
            prosody: { rooms: async () => ({ rooms: [] }), sendMove: async () => undefined } as unknown as Prosody,
            recorderBot: { recordRoom: async () => 'c-1' } as unknown as RecorderBot,
            retentionMs: 90 * 24 * 3600_000,
            retentionSweepMs: 3600_000,
            roleMarkers: { patient: parseRoleMarker('user.hospital_role=patient', 'X') },
            signingKey: { kid: 'k1', privateKey: own.privateKey },
            store,
            timeZone: 'Asia/Bangkok',
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
        });
        server = createApi({
            screen: {
                acceptedAudiences: [ 'jitsi' ],
                acceptedIssuers: [ 'chat' ],
                keyFor: async () => hospital.publicKey,
                marker: parseRoleMarker('user.hospital_role=coordinator', 'X') as never
            },
            secret: 'system-secret',
            service,
            sessions: sessionsOver(store),
            sso: {
                ...sessionsOver(store),
                authMedPsu: {} as never
            }
        });
    }

    /** Opens the API on a port. */
    async function listen(): Promise<void> {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    /** Stops the API and the service. */
    function stop(): void {
        server.close();
        server.closeAllConnections();
        service.stop();
    }

    beforeEach(() => {
        store = new Store(mkdtempSync(join(tmpdir(), 'roles-')));
    });

    afterEach(() => {
        stop();
        store.close();
    });

    /** The token of AuthMedPSU's sign-in: the account, and no role. */
    const signedIn = (id: string) => signSession({ id }, SESSION_KEY, SESSION_TTL_MS);

    /** A token of the hospital's issuer for a coordinator. */
    function issuerToken(id: string, exp = Math.floor(Date.now() / 1000) + 3600): string {
        return signToken({
            claims: {
                aud: 'jitsi',
                context: { user: { hospital_role: 'coordinator', id } },
                exp,
                iss: 'chat',
                nbf: Math.floor(Date.now() / 1000) - 60,
                sub: 'meet.jitsi'
            },
            kid: 'hospital/key',
            privateKey: hospital.privateKey
        });
    }

    /** Calls the API with a token. */
    async function call(method: string, path: string, token: string, body?: unknown): Promise<IResult> {
        const response = await fetch(`${base}${path}`, {
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            method
        });

        return { body: await response.json().catch(() => undefined), status: response.status };
    }

    describe('the access migration', () => {
        it('gives every account that exists the one role All centers and stages, a snapshot of the layout, Viewing and Acting', async () => {
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'a-1' });
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'a-2' });
            start();
            await listen();

            for (const id of [ 'a-1', 'a-2' ]) {
                const { body, status } = await call('GET', '/screen/api/roles', signedIn(id));

                assert.equal(status, 200);
                assert.equal(body.roles.length, 1);
                assert.equal(body.roles[0].name, ALL_ROLE_NAME);
                assert.deepEqual(body.roles[0].viewing.centers, [ 'c1', 'c2' ]);
                assert.deepEqual(body.roles[0].viewing, body.roles[0].acting);
                assert.ok(body.roles[0].viewing.stages.includes('intake'));
                assert.ok(body.roles[0].viewing.stages.includes('waiting'));
                assert.ok(body.roles[0].viewing.stages.includes('done'));
                assert.equal(JSON.stringify(body.roles[0]).includes('*'), false);
            }
        });

        it('lets the account work as before once it has chosen the role', async () => {
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'a-1' });
            start();
            await listen();

            const [ role ] = (await call('GET', '/screen/api/roles', signedIn('a-1'))).body.roles;
            const chosen = await call('POST', '/screen/api/role', signedIn('a-1'), { role: role.id });

            assert.equal(chosen.status, 200);
            assert.equal((await call('GET', '/screen/api/state', chosen.body.token)).status, 200);
        });

        it('runs once: a role taken away is not given back by a restart, and a new account starts with none', async () => {
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'a-1' });
            start();
            await listen();

            const [ role ] = (await call('GET', '/screen/api/roles', signedIn('a-1'))).body.roles;

            store.revokeRole('a-1', role.id);
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'a-2' });
            stop();
            start();
            await listen();

            assert.deepEqual((await call('GET', '/screen/api/roles', signedIn('a-1'))).body.roles, []);
            assert.deepEqual((await call('GET', '/screen/api/roles', signedIn('a-2'))).body.roles, []);
        });

        it('makes no role for a deployment with no accounts yet', async () => {
            start();
            await listen();

            assert.deepEqual(store.coordinatorRoles(), []);
        });
    });

    describe('after AuthMedPSU', () => {
        beforeEach(async () => {
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'a-1' });
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'admin-1' });
            store.setCoordinatorAdministrator('admin-1', true);
            start();
            await listen();
            store.addCoordinatorRole(NURSES);
            store.grantRole('a-1', NURSES.id);
        });

        it('lists the account\'s roles, with what each sees and does, and whether it administers', async () => {
            const plain = await call('GET', '/screen/api/roles', signedIn('a-1'));
            const admin = await call('GET', '/screen/api/roles', signedIn('admin-1'));

            assert.equal(plain.body.administrator, false);
            assert.deepEqual(plain.body.roles.map((r: ICoordinatorRole) => r.name).sort(), [ ALL_ROLE_NAME, NURSES.name ].sort());
            assert.deepEqual(plain.body.roles.find((r: ICoordinatorRole) => r.id === NURSES.id), NURSES);
            assert.equal(admin.body.administrator, true);
        });

        it('answers the role chosen with a session token naming it, with the exp of the token it came from', async () => {
            const first = signSession({ id: 'a-1' }, SESSION_KEY, SESSION_TTL_MS);
            const chosen = await call('POST', '/screen/api/role', first, { role: NURSES.id });

            assert.equal(chosen.status, 200);
            assert.deepEqual(chosen.body.role, NURSES);

            const traded = verifySession(chosen.body.token, SESSION_KEY);

            assert.equal(traded.role, NURSES.id);
            assert.equal(traded.exp, verifySession(first, SESSION_KEY).exp);
        });

        it('never lengthens the session when it is switched', async () => {
            const first = signSession({ id: 'a-1' }, SESSION_KEY, SESSION_TTL_MS / 2);
            const chosen = (await call('POST', '/screen/api/role', first, { role: NURSES.id })).body.token as string;
            const [ other ] = (await call('GET', '/screen/api/roles', chosen)).body.roles
                .filter((r: ICoordinatorRole) => r.id !== NURSES.id);
            const switched = (await call('POST', '/screen/api/role', chosen, { role: other.id })).body.token as string;

            assert.equal(verifySession(switched, SESSION_KEY).role, other.id);
            assert.equal(verifySession(switched, SESSION_KEY).exp, verifySession(first, SESSION_KEY).exp);
        });

        it('refuses a role the account does not hold, or that does not exist, as withdrawn', async () => {
            store.addCoordinatorRole({ ...NURSES, id: 'others', name: 'Others' });

            for (const role of [ 'others', 'nothing' ]) {
                const refused = await call('POST', '/screen/api/role', signedIn('a-1'), { role });

                assert.equal(refused.status, 403);
                assert.deepEqual(refused.body, { error: 'role_withdrawn' });
            }
            assert.equal((await call('POST', '/screen/api/role', signedIn('a-1'), {})).status, 400);
        });

        it('refuses every other route to a token that names no role', async () => {
            for (const [ method, path ] of [ [ 'GET', '/screen/api/state' ], [ 'GET', '/screen/api/today' ], [ 'GET', '/screen/api/telemed' ],
                [ 'POST', '/screen/api/encounters/e-1/stage' ], [ 'POST', '/screen/api/encounters/e-1/reopen' ] ]) {
                const refused = await call(method!, path!, signedIn('a-1'), method === 'POST' ? {} : undefined);

                assert.equal(refused.status, 403, path);
                assert.deepEqual(refused.body, { error: 'no_role_chosen' }, path);
            }
        });

        it('reads the holding of the role from the database at every request: a withdrawn role is refused at the next', async () => {
            const token = (await call('POST', '/screen/api/role', signedIn('a-1'), { role: NURSES.id })).body.token as string;

            assert.equal((await call('GET', '/screen/api/state', token)).status, 200);
            store.revokeRole('a-1', NURSES.id);

            const refused = await call('GET', '/screen/api/state', token);

            assert.equal(refused.status, 403);
            assert.deepEqual(refused.body, { error: 'role_withdrawn' });
            assert.equal((await call('POST', '/screen/api/role', token, { role: NURSES.id })).status, 403);
        });

        it('says the role in the state, as the database has it now', async () => {
            const token = (await call('POST', '/screen/api/role', signedIn('a-1'), { role: NURSES.id })).body.token as string;

            assert.deepEqual((await call('GET', '/screen/api/state', token)).body.role, NURSES);
        });

        it('refuses a session whose account was removed, as not a coordinator', async () => {
            const token = (await call('POST', '/screen/api/role', signedIn('a-1'), { role: NURSES.id })).body.token as string;

            store.removeCoordinatorAccount('a-1');
            assert.deepEqual((await call('GET', '/screen/api/state', token)).body, { error: 'not_a_coordinator' });
            assert.deepEqual(store.rolesOf('a-1'), []);
        });

        it('opens the admin page to the administrator with a role chosen or not, and to no one else', async () => {
            store.addCoordinatorRole({ ...NURSES, id: 'r-admin', name: 'For the admin' });
            store.grantRole('admin-1', 'r-admin');

            const withRole = (await call('POST', '/screen/api/role', signedIn('admin-1'), { role: 'r-admin' })).body.token as string;

            assert.equal((await call('GET', '/admin/api/me', signedIn('admin-1'))).status, 200);
            assert.equal((await call('GET', '/admin/api/me', withRole)).status, 200);
            assert.equal((await call('GET', '/admin/api/me', signedIn('a-1'))).status, 403);
        });
    });

    describe('with the hospital issuer\'s token', () => {
        beforeEach(async () => {
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'a-1' });
            start();
            await listen();
            store.addCoordinatorRole(NURSES);
            store.grantRole('a-1', NURSES.id);
        });

        it('names a coordinator account, or it is refused as not a coordinator', async () => {
            const refused = await call('GET', '/screen/api/roles', issuerToken('stranger'));

            assert.equal(refused.status, 403);
            assert.deepEqual(refused.body, { error: 'not_a_coordinator' });
            assert.deepEqual((await call('POST', '/screen/api/role', issuerToken('stranger'), { role: NURSES.id })).body,
                { error: 'not_a_coordinator' });
        });

        it('is taken by the role list, which says it does not administer', async () => {
            const { body, status } = await call('GET', '/screen/api/roles', issuerToken('a-1'));

            assert.equal(status, 200);
            assert.equal(body.administrator, false);
            assert.ok(body.roles.some((r: ICoordinatorRole) => r.id === NURSES.id));
        });

        it('is traded for a session in a role, that ends when the token does', async () => {
            const exp = Math.floor(Date.now() / 1000) + 1800;
            const traded = await call('POST', '/screen/api/role', issuerToken('a-1', exp), { role: NURSES.id });

            assert.equal(traded.status, 200);
            assert.equal(verifySession(traded.body.token, SESSION_KEY).role, NURSES.id);
            assert.equal(verifySession(traded.body.token, SESSION_KEY).exp, exp);
            assert.equal((await call('GET', '/screen/api/state', traded.body.token)).status, 200);
        });

        it('is refused everywhere else, as a token with no role', async () => {
            for (const path of [ '/screen/api/state', '/screen/api/today' ]) {
                const refused = await call('GET', path, issuerToken('a-1'));

                assert.equal(refused.status, 403);
                assert.deepEqual(refused.body, { error: 'no_role_chosen' });
            }
            assert.equal((await call('GET', '/admin/api/me', issuerToken('a-1'))).status, 403);
        });
    });

    describe('the audit log', () => {
        beforeEach(async () => {
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'a-1' });
            start();
            await listen();
            store.addCoordinatorRole(NURSES);
            store.grantRole('a-1', NURSES.id);
        });

        it('records choosing a role, and then switching it, each as an entry of its own', async () => {
            const chosen = (await call('POST', '/screen/api/role', signedIn('a-1'), { role: NURSES.id })).body.token as string;
            const [ other ] = store.rolesOf('a-1').filter(r => r.id !== NURSES.id);

            await call('POST', '/screen/api/role', chosen, { role: other?.id });

            const entries = store.audit(10).filter(e => e.kind === 'role').reverse();

            assert.deepEqual(entries.map(e => [ e.action, e.issuer, e.role, e.previousRole ]), [
                [ 'choose', 'a-1', NURSES.id, undefined ],
                [ 'switch', 'a-1', other?.id, NURSES.id ]
            ]);
        });

        it('names the role on every action a coordinator makes, and on none the system makes', async () => {
            const token = (await call('POST', '/screen/api/role', signedIn('a-1'), { role: NURSES.id })).body.token as string;
            const { encounter } = await service.startEncounter('HN1', {});
            const id = encounter?.id ?? '';

            assert.equal((await call('POST', `/screen/api/encounters/${id}/stage`, token, { stage: 'done' })).status, 200);
            await service.changeStage(id, 'done', 'system');

            const stages = store.audit(20).filter(e => e.kind === 'stage');

            assert.equal(stages.find(e => e.issuer === 'a-1')?.role, NURSES.id);
            assert.equal('role' in (stages.find(e => e.issuer === 'system') ?? {}), false);
        });
    });
});
