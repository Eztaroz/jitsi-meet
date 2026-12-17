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

interface IResult {
    body: any;
    status: number;
}

describe('the Roles tab of the admin page: its API', () => {
    let base: string;
    let server: Server;
    let service: CoordinatorService;
    let store: Store;

    /** Starts the service and its API over the store. */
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
            sso: { ...sessionsOver(store), authMedPsu: {} as never }
        });
    }

    beforeEach(async () => {
        store = new Store(mkdtempSync(join(tmpdir(), 'admin-roles-')));
        store.addCoordinatorAccount({ addedAt: new Date(), name: 'ผู้ดูแล', staffId: 'admin-1' });
        store.setCoordinatorAdministrator('admin-1', true);
        store.addCoordinatorAccount({ addedAt: new Date(), name: 'พยาบาล', staffId: 'nurse-1' });
        store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'nurse-2' });
        store.migrateAccess(undefined, new Date());
        start();
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(() => {
        server.close();
        server.closeAllConnections();
        service.stop();
        store.close();
    });

    const signedIn = (id: string) => signSession({ id }, SESSION_KEY, SESSION_TTL_MS);

    /** Calls the API with a token. */
    async function call(method: string, path: string, token: string, body?: unknown): Promise<IResult> {
        const response = await fetch(`${base}${path}`, {
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            method
        });

        return { body: await response.json().catch(() => undefined), status: response.status };
    }

    const admin = (method: string, path: string, body?: unknown) => call(method, `/admin/api${path}`, signedIn('admin-1'), body);

    const INTAKE = {
        acting: { centers: [ 'c1' ], stages: [ 'intake' ] },
        holders: [ 'nurse-1' ],
        name: 'Intake',
        viewing: { centers: [ 'c1' ], stages: [ 'waiting', 'intake' ] }
    };

    it('lists the roles with their holders and what the layout offers them', async () => {
        await admin('POST', '/roles', INTAKE);

        const { body, status } = await admin('GET', '/roles');

        assert.equal(status, 200);
        assert.deepEqual(body.centers.map((c: { id: string; }) => c.id), [ 'c1', 'c2' ]);
        assert.ok(body.stages.some((s: { id: string; }) => s.id === 'intake'));
        assert.equal(body.roles.length, 1);
        assert.equal(body.roles[0].holderCount, 1);
        assert.deepEqual(body.roles[0].holders, [ { name: 'พยาบาล', staffId: 'nurse-1' } ]);
    });

    it('is for administrators only', async () => {
        const refused = await call('GET', '/admin/api/roles', signedIn('nurse-1'));

        assert.equal(refused.status, 403);
        assert.deepEqual(refused.body, { error: 'not_an_administrator' });
        assert.equal((await call('POST', '/admin/api/roles', signedIn('nurse-1'), INTAKE)).status, 403);
    });

    it('creates a role, gives it to its holders and audits it with its access', async () => {
        const created = await admin('POST', '/roles', INTAKE);

        assert.equal(created.status, 201);
        assert.deepEqual(store.rolesOf('nurse-1').map(r => r.name), [ 'Intake' ]);
        assert.deepEqual(store.rolesOf('nurse-2'), []);

        const [ entry ] = store.audit(1);

        assert.equal(entry?.kind, 'role_change');
        assert.equal(entry?.action, 'create');
        assert.equal(entry?.issuer, 'admin-1');
        assert.equal(entry?.before, null);
        assert.deepEqual(entry?.after, { acting: INTAKE.acting, holders: [ 'nurse-1' ], name: 'Intake', viewing: INTAKE.viewing });
    });

    it('refuses an empty or a taken name', async () => {
        await admin('POST', '/roles', INTAKE);

        for (const name of [ '', '   ' ]) {
            const refused = await admin('POST', '/roles', { ...INTAKE, name });

            assert.equal(refused.status, 400);
            assert.deepEqual(refused.body, { error: 'empty_role_name' });
        }

        const taken = await admin('POST', '/roles', { ...INTAKE, name: 'intake ' });

        assert.equal(taken.status, 409);
        assert.deepEqual(taken.body, { error: 'role_name_taken' });
        assert.equal(store.coordinatorRoles().length, 1);
    });

    it('never saves Acting outside Viewing', async () => {
        const outside = { ...INTAKE, acting: { centers: [ 'c1' ], stages: [ 'done' ] } };
        const refused = await admin('POST', '/roles', outside);

        assert.equal(refused.status, 400);
        assert.equal(refused.body.error, 'acting_outside_viewing');
        assert.deepEqual(store.coordinatorRoles(), []);

        const made = await admin('POST', '/roles', INTAKE);
        const edit = await admin('PUT', `/roles/${made.body.id}`, { ...outside, name: 'Intake' });

        assert.equal(edit.status, 400);
        assert.deepEqual(store.coordinatorRole(made.body.id)?.acting, INTAKE.acting);
        assert.equal((await admin('POST', '/roles', { ...INTAKE, acting: { centers: [ 'c2' ], stages: [] }, name: 'Other' })).status, 400);
    });

    it('refuses a center, a stage or a holder that does not exist', async () => {
        const center = await admin('POST', '/roles', { ...INTAKE, viewing: { centers: [ 'c1', 'nowhere' ], stages: [ 'intake' ] } });
        const stage = await admin('POST', '/roles', { ...INTAKE, viewing: { centers: [ 'c1' ], stages: [ 'ghost', 'intake' ] } });
        const holder = await admin('POST', '/roles', { ...INTAKE, holders: [ 'nobody' ] });

        assert.deepEqual(center.body, { error: 'unknown_center', ids: [ 'nowhere' ] });
        assert.deepEqual(stage.body, { error: 'unknown_stage', ids: [ 'ghost' ] });
        assert.deepEqual(holder.body, { error: 'unknown_account', ids: [ 'nobody' ] });
        assert.deepEqual(store.coordinatorRoles(), []);
    });

    it('edits a role, moves its holders, and audits the access before and after', async () => {
        const made = await admin('POST', '/roles', INTAKE);
        const wider = {
            acting: { centers: [ 'c1', 'c2' ], stages: [ 'intake' ] },
            holders: [ 'nurse-2' ],
            name: 'Intake and more',
            viewing: { centers: [ 'c1', 'c2' ], stages: [ 'waiting', 'intake', 'done' ] }
        };
        const edited = await admin('PUT', `/roles/${made.body.id}`, wider);

        assert.equal(edited.status, 200);
        assert.deepEqual(store.coordinatorRole(made.body.id)?.viewing, wider.viewing);
        assert.deepEqual(store.roleHolders(made.body.id), [ 'nurse-2' ]);

        const [ entry ] = store.audit(1);

        assert.equal(entry?.action, 'update');
        assert.deepEqual(entry?.before, { acting: INTAKE.acting, holders: [ 'nurse-1' ], name: 'Intake', viewing: INTAKE.viewing });
        assert.deepEqual(entry?.after, wider);
        assert.equal((await admin('PUT', '/roles/nothing', wider)).status, 404);
    });

    it('lets a role keep its own name when it is saved', async () => {
        const made = await admin('POST', '/roles', INTAKE);

        assert.equal((await admin('PUT', `/roles/${made.body.id}`, INTAKE)).status, 200);
    });

    it('shows an edit on an open screen at its next request, with no new choice', async () => {
        const made = await admin('POST', '/roles', INTAKE);
        const token = (await call('POST', '/screen/api/role', signedIn('nurse-1'), { role: made.body.id })).body.token as string;

        assert.deepEqual((await call('GET', '/screen/api/state', token)).body.role.viewing.stages, [ 'waiting', 'intake' ]);
        await admin('PUT', `/roles/${made.body.id}`, { ...INTAKE, viewing: { centers: [ 'c1' ], stages: [ 'waiting', 'intake', 'done' ] } });
        assert.deepEqual((await call('GET', '/screen/api/state', token)).body.role.viewing.stages, [ 'waiting', 'intake', 'done' ]);
    });

    it('deletes a held role: its sessions are sent to the picker at the next request, and the holders and access are audited', async () => {
        const made = await admin('POST', '/roles', INTAKE);
        const token = (await call('POST', '/screen/api/role', signedIn('nurse-1'), { role: made.body.id })).body.token as string;
        const gone = await admin('DELETE', `/roles/${made.body.id}`);

        assert.equal(gone.status, 204);
        assert.deepEqual(store.coordinatorRoles(), []);

        const refused = await call('GET', '/screen/api/state', token);

        assert.equal(refused.status, 403);
        assert.deepEqual(refused.body, { error: 'role_withdrawn' });

        const [ entry ] = store.audit(1);

        assert.equal(entry?.action, 'delete');
        assert.deepEqual(entry?.before, { acting: INTAKE.acting, holders: [ 'nurse-1' ], name: 'Intake', viewing: INTAKE.viewing });
        assert.equal(entry?.after, null);
        assert.equal((await admin('DELETE', `/roles/${made.body.id}`)).status, 404);
    });

    it('gives an account a role and takes it away at once, each tick audited with the roles before and after', async () => {
        const made = await admin('POST', '/roles', { ...INTAKE, holders: [] });
        const path = `/accounts/nurse-2/roles/${made.body.id}`;
        const granted = await admin('PUT', path);

        assert.equal(granted.status, 200);
        assert.deepEqual(granted.body.roles.map((r: { name: string; }) => r.name), [ 'Intake' ]);
        assert.deepEqual(granted.body.roles[0].viewing, INTAKE.viewing);
        assert.deepEqual((await call('GET', '/screen/api/roles', signedIn('nurse-2'))).body.roles.map((r: { id: string; }) => r.id), [ made.body.id ]);

        const [ grant ] = store.audit(1);

        assert.equal(grant?.action, 'grant');
        assert.equal(grant?.target, 'nurse-2');
        assert.deepEqual((grant?.before as { roles: string[]; }).roles, []);
        assert.deepEqual((grant?.after as { roles: string[]; }).roles, [ 'Intake' ]);

        assert.equal((await admin('DELETE', path)).status, 200);
        assert.deepEqual(store.rolesOf('nurse-2'), []);
        assert.equal(store.audit(1)[0]?.action, 'revoke');

        const before = store.audit(10).length;

        await admin('DELETE', path);
        assert.equal(store.audit(10).length, before, 'taking a role the account does not hold changes nothing');
        assert.equal((await admin('PUT', '/accounts/nobody/roles/x')).status, 404);
        assert.equal((await admin('PUT', '/accounts/nurse-2/roles/x')).status, 404);
    });

    it('lists the roles an account holds in the Accounts tab', async () => {
        const made = await admin('POST', '/roles', INTAKE);
        const { body } = await admin('GET', '/accounts');
        const nurse = body.accounts.find((a: { staffId: string; }) => a.staffId === 'nurse-1');

        assert.deepEqual(nurse.roles.map((r: { id: string; }) => r.id), [ made.body.id ]);
    });

    it('lists the role changes in History', async () => {
        const made = await admin('POST', '/roles', INTAKE);

        await admin('DELETE', `/roles/${made.body.id}`);

        const { body } = await admin('GET', '/history');

        assert.deepEqual(body.entries.map((e: { action: string; }) => e.action), [ 'delete', 'create' ]);
        assert.equal(body.entries[0].before.name, 'Intake');
    });
});
