import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';

import { DatabaseError, MariaDbClient } from '../src/mariadbClient.ts';
import { type IMariaDbConfig, MariaDbStore } from '../src/mariadbStore.ts';
import { type IMigration, MIGRATIONS, applyMigrations } from '../src/migrations.ts';
import { type IMove, initialState, step } from '../src/rules.ts';
import { diffState } from '../src/stateChanges.ts';
import { Store, newMoveRecord } from '../src/store.ts';
import type { ISurvey } from '../src/surveys.ts';

import { backends, testMariaDb, wipeMariaDb } from './storeBackends.ts';

const T0 = new Date('2030-01-01T08:00:00Z');

describe('what changed between two states', () => {
    it('lists only the encounters, moves and rooms that are new or different, then the audit entries', () => {
        const a = step(initialState(), { at: T0, hn: 'A', type: 'start_encounter' });
        const b = step(a.state, { at: new Date(T0.getTime() + 500), hn: 'B', type: 'start_encounter' });
        const entry = { at: T0, issuer: 'system', kind: 'stage' as const, outcome: 'ok', encounterId: 'e', from: 'waiting' as const, to: 'intake' as const };
        const next = { ...b.state, patientRooms: { p1: 'r1' } };

        assert.deepEqual(diffState(a.state, next, new Map(), new Map(), [ entry ]), [
            { encounter: b.state.encounters[1], kind: 'encounter' },
            { identityId: 'p1', kind: 'patient_room', room: 'r1' },
            { audit: entry, kind: 'audit' }
        ]);
        assert.deepEqual(diffState(next, next, new Map(), new Map()), []);
    });
});

// One suite, run against every database there is: SQLite always, MariaDB when COORDINATOR_TEST_MARIADB is set.
const databases = backends();

afterEach(() => databases[0].closeAll());

describe('a SQLite database made by an older release', () => {
    it('opens a database made before stages, giving its encounters a history of the stage they were in', () => {
        const dir = mkdtempSync(join(tmpdir(), 'store-'));
        const old = new DatabaseSync(join(dir, 'coordinator.sqlite'));

        old.exec('CREATE TABLE encounters (id TEXT PRIMARY KEY, hn TEXT NOT NULL, stage TEXT NOT NULL, started_at TEXT NOT NULL)');
        old.prepare('INSERT INTO encounters VALUES (?, ?, ?, ?)').run('e1', 'A', 'waiting', T0.toISOString());
        old.close();

        const [ encounter ] = new Store(dir).load().encounters;

        assert.equal(encounter.stage, 'waiting');
        assert.deepEqual(encounter.stageStartedAt, T0);
        assert.deepEqual(encounter.history, [ { at: T0, stage: 'waiting' } ]);
    });

    it('opens a database made before consultations could end, and keeps when one ends', () => {
        const dir = mkdtempSync(join(tmpdir(), 'store-'));
        const old = new DatabaseSync(join(dir, 'coordinator.sqlite'));

        old.exec(`CREATE TABLE consultations (id TEXT PRIMARY KEY, encounter_id TEXT NOT NULL, recorder_bot TEXT NOT NULL,
            recording INTEGER NOT NULL, started_at TEXT NOT NULL)`);
        old.prepare('INSERT INTO consultations VALUES (?, ?, ?, ?, ?)').run('c1', 'e1', 'bot-1', 1, T0.toISOString());
        old.close();

        const store = new Store(dir);
        const before = { encounterId: 'e1', id: 'c1', recorderBot: 'bot-1', recording: true, startedAt: T0 };
        const endedAt = new Date(T0.getTime() + 60_000);

        try {
            assert.deepEqual(store.consultationsOf('e1'), [ before ]);
            store.apply([ { consultation: { ...before, endedAt }, kind: 'consultation' } ]);
            assert.deepEqual(store.consultationsOf('e1'), [ { ...before, endedAt } ]);
        } finally {
            store.close();
        }
    });
});

describe('a SQLite file', () => {
    // Every HN and name here is made up.
    it('keeps nothing of a telemed appointment deleted from it, in its free pages either (ADR 0026)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'store-'));
        const store = new Store(dir);
        const appointment = (name: string) => ({ clinicCode: 'GYN', doctorCode: 205, hn: '9000001', name });
        const holds = (name: string) =>
            readdirSync(dir).some(file => readFileSync(join(dir, file)).includes(name));

        store.replaceTelemedDay('2030-01-01', [ appointment('Replaced Patient') ], T0);
        assert.ok(holds('Replaced Patient'));

        store.replaceTelemedDay('2030-01-01', [ appointment('Swept Patient') ], T0);
        assert.ok(!holds('Replaced Patient'));

        store.deleteTelemedDaysBefore('2030-01-02');
        store.close();

        assert.ok(!holds('Swept Patient'));
    });
});

for (const backend of databases) {
    const { fresh } = backend;

    describe(`the store (${backend.name})`, () => {
        it('keeps encounters, with their stage history and whether they were left unfinished, across a restart', async () => {
            const open = await fresh();
            const started = step(initialState(), { at: T0, hn: 'A', type: 'start_encounter' });
            const moved = step(started.state, {
                at: new Date(T0.getTime() + 60_000), encounterId: started.encounter?.id as string, stage: 'intake', type: 'change_stage'
            });
            const closed = step(moved.state, { at: new Date(T0.getTime() + 120_000), type: 'close_day' });
            const store = open();

            store.apply(closed.state.encounters.map(encounter => ({ encounter, kind: 'encounter' as const })));
            store.close();

            const loaded = open().load();

            assert.deepEqual(loaded.encounters, closed.state.encounters);
            assert.equal(loaded.encounters[0].unfinished, true);
            assert.deepEqual(loaded.encounters[0].history.map(h => h.stage), [ 'waiting', 'intake', 'done' ]);
        });
    });

    describe(`who marked an encounter done (${backend.name})`, () => {
        it('keeps doneBy across a restart, and not once it is reopened', async () => {
            const open = await fresh();
            const started = step(initialState(), { at: T0, hn: 'A', type: 'start_encounter' });
            const id = started.encounter?.id as string;
            const done = step(started.state, { at: new Date(T0.getTime() + 60_000), encounterId: id, issuer: 'coord-1', stage: 'done', type: 'change_stage' });
            const store = open();

            store.apply(done.state.encounters.map(encounter => ({ encounter, kind: 'encounter' as const })));
            store.close();
            assert.equal(open().load().encounters[0].doneBy, 'coord-1');

            const reopened = step(done.state, { at: new Date(T0.getTime() + 120_000), encounterId: id, type: 'reopen_encounter' });
            const again = open();

            again.apply(reopened.state.encounters.map(encounter => ({ encounter, kind: 'encounter' as const })));
            again.close();
            assert.deepEqual(open().load().encounters, reopened.state.encounters);
            assert.equal('doneBy' in open().load().encounters[0], false);
        });
    });

    describe(`the coordinator accounts (${backend.name})`, () => {
        it('keeps who may sign in to the screen, across a restart, and adds each staff id once', async () => {
            const open = await fresh();
            const store = open();

            assert.equal(store.addCoordinatorAccount({ addedAt: T0, name: 'Coordinator C', staffId: '12345' }), true);
            assert.equal(store.addCoordinatorAccount({ addedAt: T0, staffId: '00042' }), true);
            assert.equal(store.addCoordinatorAccount({ addedAt: new Date(T0.getTime() + 1000), name: 'Other', staffId: '12345' }), false);
            store.close();

            const again = open();

            assert.deepEqual(again.coordinatorAccount('12345'), { addedAt: T0, name: 'Coordinator C', staffId: '12345' });
            assert.deepEqual(again.coordinatorAccounts().map(a => a.staffId), [ '00042', '12345' ]);
            assert.equal(again.coordinatorAccount('99999'), undefined);
        });

        it('notes each sign-in, with the name AuthMedPSU gave, and keeps the name when it gave none', async () => {
            const store = (await fresh())();
            const later = new Date(T0.getTime() + 60_000);

            store.addCoordinatorAccount({ addedAt: T0, name: 'Old Name', staffId: '12345' });
            store.noteCoordinatorSignIn('12345', undefined, T0);
            assert.equal(store.coordinatorAccount('12345')?.name, 'Old Name');
            store.noteCoordinatorSignIn('12345', 'New Name', later);
            assert.deepEqual(store.coordinatorAccount('12345'), { addedAt: T0, name: 'New Name', signedInAt: later, staffId: '12345' });

            // Signing in never makes an account.
            store.noteCoordinatorSignIn('99999', 'Stranger', later);
            assert.equal(store.coordinatorAccount('99999'), undefined);
        });

        it('removes an account, and says whether there was one', async () => {
            const store = (await fresh())();

            store.addCoordinatorAccount({ addedAt: T0, staffId: '12345' });
            assert.equal(store.removeCoordinatorAccount('12345'), true);
            assert.equal(store.removeCoordinatorAccount('12345'), false);
            assert.equal(store.coordinatorAccount('12345'), undefined);
        });

        it('keeps the administrator flag across a restart; an account starts without it', async () => {
            const open = await fresh();
            const store = open();

            store.addCoordinatorAccount({ addedAt: T0, staffId: '12345' });
            assert.equal(store.setCoordinatorAdministrator('12345', true), true);
            assert.equal(store.setCoordinatorAdministrator('99999', true), false);
            assert.equal(store.coordinatorAccount('00001'), undefined);
            store.close();

            const again = open();

            assert.deepEqual(again.coordinatorAccount('12345'), { addedAt: T0, administrator: true, staffId: '12345' });
            again.setCoordinatorAdministrator('12345', false);
            assert.deepEqual(again.coordinatorAccount('12345'), { addedAt: T0, staffId: '12345' });
        });

        it('keeps the accounts through the retention sweep', async () => {
            const store = (await fresh())();

            store.addCoordinatorAccount({ addedAt: T0, staffId: '12345' });
            store.sweep(new Date(T0.getTime() + 1000 * 24 * 60 * 60 * 1000));
            assert.ok(store.coordinatorAccount('12345'));
        });
    });

    describe(`the coordinator roles (${backend.name})`, () => {
        const ROLE = {
            acting: { centers: [ 'c1' ], stages: [ 'intake' ] },
            id: 'nurses',
            name: 'Intake nurses',
            viewing: { centers: [ 'c1' ], stages: [ 'waiting', 'intake' ] }
        };

        it('keeps a role and who holds it across a restart, and takes a holding away at once', async () => {
            const open = await fresh();
            const store = open();

            store.addCoordinatorAccount({ addedAt: T0, staffId: '12345' });
            assert.equal(store.addCoordinatorRole(ROLE), true);
            assert.equal(store.addCoordinatorRole({ ...ROLE, id: 'other' }), false, 'a name is taken once');
            assert.equal(store.grantRole('12345', 'nurses'), true);
            assert.equal(store.grantRole('99999', 'nurses'), false);
            assert.equal(store.grantRole('12345', 'nothing'), false);
            store.close();

            const again = open();

            assert.deepEqual(again.coordinatorRole('nurses'), ROLE);
            assert.deepEqual(again.rolesOf('12345'), [ ROLE ]);
            assert.deepEqual(again.roleHeldBy('12345', 'nurses'), ROLE);
            assert.equal(again.revokeRole('12345', 'nurses'), true);
            assert.equal(again.revokeRole('12345', 'nurses'), false);
            assert.equal(again.roleHeldBy('12345', 'nurses'), undefined);
            assert.deepEqual(again.coordinatorRoles(), [ ROLE ]);
        });

        it('edits a role keeping its holders, lists them, and deletes it with its holdings', async () => {
            const open = await fresh();
            const store = open();
            const edited = { ...ROLE, name: 'Nurses', viewing: { centers: [ 'c1', 'c2' ], stages: [ 'waiting', 'intake' ] } };

            store.addCoordinatorAccount({ addedAt: T0, staffId: '12345' });
            store.addCoordinatorAccount({ addedAt: T0, staffId: '00042' });
            store.addCoordinatorRole(ROLE);
            store.grantRole('12345', 'nurses');
            store.grantRole('00042', 'nurses');
            assert.deepEqual(store.roleHolders('nurses'), [ '00042', '12345' ]);
            assert.equal(store.updateCoordinatorRole(edited), true);
            assert.equal(store.updateCoordinatorRole({ ...edited, id: 'nothing' }), false);
            store.close();

            const again = open();

            assert.deepEqual(again.coordinatorRole('nurses'), edited);
            assert.deepEqual(again.roleHolders('nurses'), [ '00042', '12345' ]);
            assert.equal(again.removeCoordinatorRole('nurses'), true);
            assert.equal(again.removeCoordinatorRole('nurses'), false);
            assert.deepEqual(again.roleHolders('nurses'), []);
            assert.deepEqual(again.rolesOf('12345'), []);
            assert.equal(again.roleHeldBy('12345', 'nurses'), undefined);
        });

        it('drops the holdings of an account that is removed', async () => {
            const store = (await fresh())();

            store.addCoordinatorAccount({ addedAt: T0, staffId: '12345' });
            store.addCoordinatorRole(ROLE);
            store.grantRole('12345', 'nurses');
            store.removeCoordinatorAccount('12345');
            store.addCoordinatorAccount({ addedAt: T0, staffId: '12345' });
            assert.deepEqual(store.rolesOf('12345'), []);
        });

        it('runs the access migration once: the role goes to every account, and it is noted', async () => {
            const open = await fresh();
            const store = open();

            store.addCoordinatorAccount({ addedAt: T0, staffId: '12345' });
            store.addCoordinatorAccount({ addedAt: T0, staffId: '00042' });
            assert.equal(store.accessMigrated(), false);
            store.migrateAccess(ROLE, T0);
            store.close();

            const again = open();

            assert.equal(again.accessMigrated(), true);
            assert.deepEqual(again.rolesOf('12345'), [ ROLE ]);
            assert.deepEqual(again.rolesOf('00042'), [ ROLE ]);
        });
    });

    describe(`an encounter that started from an appointment (${backend.name})`, () => {
        it('keeps its time of day across a restart, and none for one without', async () => {
            const open = await fresh();
            const timed = step(initialState(), { appointmentTime: '09:30', at: T0, hn: 'A', type: 'start_encounter' });
            const both = step(timed.state, { at: new Date(T0.getTime() + 500), hn: 'B', type: 'start_encounter' });
            const store = open();

            store.apply(both.state.encounters.map(encounter => ({ encounter, kind: 'encounter' as const })));
            store.close();

            const loaded = open().load().encounters;

            assert.deepEqual(loaded, both.state.encounters);
            assert.deepEqual(loaded.map(e => e.appointmentTime), [ '09:30', undefined ]);
        });
    });

    describe(`writing what changed (${backend.name})`, () => {
        it('writes one encounter and leaves the others as they were', async () => {
            const open = await fresh();
            const a = step(initialState(), { at: T0, hn: 'A', type: 'start_encounter' });
            const b = step(a.state, { at: new Date(T0.getTime() + 500), hn: 'B', type: 'start_encounter' });
            const staged = step(b.state, { at: new Date(T0.getTime() + 1000), encounterId: a.encounter?.id as string, stage: 'intake', type: 'change_stage' });
            const store = open();

            store.apply(b.state.encounters.map(encounter => ({ encounter, kind: 'encounter' as const })));
            store.apply([ { encounter: staged.state.encounters.find(e => e.hn === 'A') as never, kind: 'encounter' } ]);
            store.close();

            assert.deepEqual(open().load().encounters, staged.state.encounters);
        });

        it('keeps the rooms of patients and the stations of staff, and deletes one on request', async () => {
            const open = await fresh();
            const store = open();

            store.apply([ { identityId: 'p1', kind: 'patient_room', room: 'r1' }, { identityId: 'p2', kind: 'patient_room', room: 'r2' },
                { identityId: 's1', kind: 'staff_station', station: 'intake' } ]);
            store.apply([ { identityId: 'p1', kind: 'patient_room', room: undefined } ]);
            store.close();

            const loaded = open();

            assert.deepEqual(loaded.patientRooms(), { p2: 'r2' });
            assert.deepEqual(loaded.staffStations(), { s1: 'intake' });
        });
    });

    describe(`being the active instance (${backend.name})`, () => {
        it('holds the active place once it has taken it, and says so', async () => {
            const store = (await fresh())();

            assert.equal(store.holdsActive(), !backend.exclusive);
            assert.equal(store.acquireActive(), true);
            assert.equal(store.holdsActive(), true);
            assert.equal(store.acquireActive(), true);
        });

        it('can be written while the database can, and refuses once it cannot', async () => {
            const store = (await fresh())();

            store.acquireActive();
            store.checkWritable();
            store.close();
            assert.throws(() => store.checkWritable(), DatabaseError);
        });

        if (backend.exclusive) {
            it('leaves a second instance standby while the first holds the place, and gives it up when the first stops', async () => {
                const open = await fresh();
                const first = open();
                const second = open();

                assert.equal(first.acquireActive(), true);
                assert.equal(second.acquireActive(), false);
                assert.equal(second.holdsActive(), false);

                // What the active instance wrote is what the one taking over reads.
                const started = step(initialState(), { at: T0, hn: 'A', type: 'start_encounter' });

                first.apply(started.state.encounters.map(encounter => ({ encounter, kind: 'encounter' as const })));
                first.close();

                assert.equal(second.acquireActive(), true);
                assert.deepEqual(second.load().encounters, started.state.encounters);
            });

            it('refuses writes from an instance that is not the active one', async () => {
                const open = await fresh();
                const first = open();
                const second = open();

                first.acquireActive();
                assert.equal(second.acquireActive(), false);
                assert.throws(() => second.checkWritable(), DatabaseError);
                first.checkWritable();
            });
        }
    });

    describe(`the audit log and the retention sweep (${backend.name})`, () => {
        const DAY = 24 * 60 * 60 * 1000;
        const entry = (at: Date) => ({ at, issuer: 'system', kind: 'stage' as const, outcome: 'ok', encounterId: 'e', from: 'waiting' as const, to: 'intake' as const });

        it('keeps audit entries, the newest first', async () => {
            const open = await fresh();
            const store = open();

            store.addAudit(entry(new Date('2030-01-01T08:00:00Z')));
            store.addAudit(entry(new Date('2030-01-01T09:00:00Z')));

            assert.deepEqual(store.audit(10).map(e => e.at.toISOString()), [ '2030-01-01T09:00:00.000Z', '2030-01-01T08:00:00.000Z' ]);
        });

        it('deletes the audit entries and encounters older than the retention period and leaves the rest', async () => {
            const open = await fresh();
            const now = new Date('2030-06-01T00:00:00Z');
            const store = open();
            const old = step(initialState(), { at: new Date(now.getTime() - 100 * DAY), hn: 'OLD', type: 'start_encounter' });
            const recent = step(old.state, { at: new Date(now.getTime() - 10 * DAY), hn: 'NEW', type: 'start_encounter' });

            store.apply(recent.state.encounters.map(encounter => ({ encounter, kind: 'encounter' as const })));
            store.addAudit(entry(new Date(now.getTime() - 100 * DAY)));
            store.addAudit(entry(new Date(now.getTime() - 10 * DAY)));

            const removed = store.sweep(new Date(now.getTime() - 90 * DAY));

            assert.equal(removed.audit, 1);
            assert.equal(removed.encounters, 1);
            assert.deepEqual(store.load().encounters.map(e => e.hn), [ 'NEW' ]);
            assert.equal(store.audit(10).length, 1);
        });
    });

    describe(`saving audit entries with the moves (${backend.name})`, () => {
        const move = {
            destination: 'b', endpointId: 'e', fromRoom: 'a', id: 'm-1', startedAt: new Date('2030-01-01T08:00:00Z'),
            state: 'done', toRoom: 'b'
        } as unknown as IMove;
        const entry = (at: Date) => ({ at, issuer: 'system', kind: 'stage' as const, outcome: 'ok', encounterId: 'e', from: 'waiting' as const, to: 'intake' as const });

        it('saves the entries and the audited flag together', async () => {
            const open = await fresh();
            const store = open();

            store.apply([ { kind: 'move', move, record: { ...newMoveRecord(), audited: true } },
                { audit: entry(new Date('2030-01-01T09:00:00Z')), kind: 'audit' } ]);

            assert.equal(store.audit(10).length, 1);
            assert.equal(store.loadMoveRecords().get('m-1')?.audited, true);
        });

        it('saves neither when one of them cannot be saved', async () => {
            const open = await fresh();
            const store = open();

            assert.throws(() => store.apply([ { kind: 'move', move, record: { ...newMoveRecord(), audited: true } },
                { audit: entry(new Date(NaN)), kind: 'audit' } ]));

            assert.equal(store.audit(10).length, 0);
            assert.equal(store.loadMoveRecords().size, 0);
        });
    });

    describe(`the satisfaction surveys (${backend.name})`, () => {
        const DAY = 24 * 60 * 60 * 1000;
        const survey = (id: string, submittedAt: Date): ISurvey => ({
            aspects: { care: 5 },
            comment: 'ขอบคุณครับ',
            encounterId: 'enc-1',
            hn: '6512345',
            hnSource: 'known',
            id,
            rating: 5,
            room: 'own_room',
            stage: 'examination',
            submittedAt,
            tags: [ 'kind' ]
        });

        it('keeps surveys across a restart and reads those of a period, oldest first', async () => {
            const open = await fresh();
            const store = open();

            store.addSurvey(survey('b', new Date('2030-01-02T08:00:00Z')));
            store.addSurvey(survey('a', new Date('2030-01-01T08:00:00Z')));
            store.addSurvey(survey('c', new Date('2030-01-03T08:00:00Z')));
            store.close();

            const surveys = open().surveys(new Date('2030-01-01T00:00:00Z'), new Date('2030-01-02T23:59:59Z'));

            assert.deepEqual(surveys, [ survey('a', new Date('2030-01-01T08:00:00Z')), survey('b', new Date('2030-01-02T08:00:00Z')) ]);
        });

        it('deletes the surveys older than the retention period', async () => {
            const open = await fresh();
            const now = new Date('2030-06-01T00:00:00Z');
            const store = open();

            store.addSurvey(survey('old', new Date(now.getTime() - 100 * DAY)));
            store.addSurvey(survey('new', new Date(now.getTime() - 10 * DAY)));

            assert.equal(store.sweep(new Date(now.getTime() - 90 * DAY)).surveys, 1);
            assert.deepEqual(store.surveys(new Date(0), now).map(s => s.id), [ 'new' ]);
        });
    });

    describe(`the NHSO bypass days (${backend.name})`, () => {
        const DAY = 24 * 60 * 60 * 1000;
        const declared = (day: string, declaredAt: Date) => ({ day, declaredAt, declaredBy: 'coordinator-1' });

        it('keeps each day across a restart, reads those of a period by day, and keeps a cancelling', async () => {
            const open = await fresh();
            const store = open();
            const cancelled = {
                ...declared('2030-01-02', new Date('2030-01-02T01:00:00Z')),
                cancelledAt: new Date('2030-01-02T01:05:00Z'),
                cancelledBy: 'coordinator-2'
            };

            store.putBypassDay(declared('2030-01-03', new Date('2030-01-03T01:00:00Z')));
            store.putBypassDay(declared('2030-01-02', new Date('2030-01-02T01:00:00Z')));
            store.putBypassDay(declared('2030-01-05', new Date('2030-01-05T01:00:00Z')));
            store.putBypassDay(cancelled);
            store.close();

            assert.deepEqual(open().bypassDays('2030-01-01', '2030-01-04'),
                [ cancelled, declared('2030-01-03', new Date('2030-01-03T01:00:00Z')) ]);
        });

        it('deletes the days older than the retention period', async () => {
            const open = await fresh();
            const now = new Date('2030-06-01T00:00:00Z');
            const store = open();

            store.putBypassDay(declared('2030-02-21', new Date(now.getTime() - 100 * DAY)));
            store.putBypassDay(declared('2030-05-22', new Date(now.getTime() - 10 * DAY)));

            assert.equal(store.sweep(new Date(now.getTime() - 90 * DAY)).bypassDays, 1);
            assert.deepEqual(store.bypassDays('2030-01-01', '2030-12-31').map(d => d.day), [ '2030-05-22' ]);
        });
    });

    describe(`the day's telemed appointments (${backend.name})`, () => {
        // Every HN and name here is made up.
        const timed = { clinicCode: 'GYN', doctorCode: 205, hn: '9000001', name: 'ผู้ป่วย ทดสอบ', time: '09:30' };
        const untimed = { clinicCode: 'MED', doctorCode: 7, hn: '9000002', name: '' };
        const read = new Date('2030-01-02T01:00:00Z');
        const again = new Date('2030-01-02T01:05:00Z');

        it('has nothing, and no read, for a day never read', async () => {
            const open = await fresh();

            assert.deepEqual(open().telemedDay('2030-01-02'), { appointments: [], failed: false });
        });

        it('keeps a day\'s appointments in their order, with when they were read, across a restart', async () => {
            const open = await fresh();
            const store = open();

            store.replaceTelemedDay('2030-01-02', [ timed, untimed ], read);
            store.close();

            assert.deepEqual(open().telemedDay('2030-01-02'),
                { appointments: [ timed, untimed ], failed: false, readAt: read });
        });

        it('replaces a day wholesale at the next read, and leaves other days alone', async () => {
            const open = await fresh();
            const store = open();

            store.replaceTelemedDay('2030-01-01', [ timed ], read);
            store.replaceTelemedDay('2030-01-02', [ timed, untimed ], read);
            store.replaceTelemedDay('2030-01-02', [ untimed ], again);

            assert.deepEqual(store.telemedDay('2030-01-02'),
                { appointments: [ untimed ], failed: false, readAt: again });
            assert.deepEqual(store.telemedDay('2030-01-01').appointments, [ timed ]);
        });

        it('keeps the copy and when it was read after a failed read, until one succeeds', async () => {
            const open = await fresh();
            const store = open();

            store.replaceTelemedDay('2030-01-02', [ timed ], read);
            store.noteTelemedReadFailed('2030-01-02');

            assert.deepEqual(store.telemedDay('2030-01-02'), { appointments: [ timed ], failed: true, readAt: read });

            store.replaceTelemedDay('2030-01-02', [], again);

            assert.deepEqual(store.telemedDay('2030-01-02'), { appointments: [], failed: false, readAt: again });
        });

        it('records a failure of a day that was never read', async () => {
            const open = await fresh();
            const store = open();

            store.noteTelemedReadFailed('2030-01-02');
            store.noteTelemedReadFailed('2030-01-02');

            assert.deepEqual(store.telemedDay('2030-01-02'), { appointments: [], failed: true });
        });

        it('deletes every day before a day, names and read status alike', async () => {
            const open = await fresh();
            const store = open();

            store.replaceTelemedDay('2029-12-31', [ timed, untimed ], read);
            store.noteTelemedReadFailed('2030-01-01');
            store.replaceTelemedDay('2030-01-02', [ timed ], read);

            assert.equal(store.deleteTelemedDaysBefore('2030-01-02'), 2);
            assert.deepEqual(store.telemedDay('2029-12-31'), { appointments: [], failed: false });
            assert.deepEqual(store.telemedDay('2030-01-01'), { appointments: [], failed: false });
            assert.deepEqual(store.telemedDay('2030-01-02').appointments, [ timed ]);
        });
    });

    describe(`consultations (${backend.name})`, () => {
        const consultation = (id: string, encounterId: string, recording = true) =>
            ({ encounterId, id, recorderBot: 'bot-1', recording, startedAt: T0 });

        it('keeps each consultation, with its encounter, recorder bot and whether it is recording, across a restart', async () => {
            const open = await fresh();
            const store = open();

            store.apply([ { consultation: consultation('c1', 'e1'), kind: 'consultation' },
                { consultation: consultation('c2', 'e2'), kind: 'consultation' } ]);
            store.apply([ { consultation: consultation('c1', 'e1', false), kind: 'consultation' } ]);
            store.close();

            const loaded = open();

            assert.deepEqual(loaded.consultationsOf('e1'), [ consultation('c1', 'e1', false) ]);
            assert.deepEqual(loaded.consultationsOf('e2'), [ consultation('c2', 'e2') ]);
            assert.deepEqual(loaded.consultationsOf('nope'), []);
        });

        it('reads only the consultations that are, or are not, recording', async () => {
            const store = (await fresh())();

            store.apply([ { consultation: consultation('c1', 'e1'), kind: 'consultation' },
                { consultation: consultation('c2', 'e2', false), kind: 'consultation' } ]);

            assert.deepEqual(store.consultationsByRecording(true), [ consultation('c1', 'e1') ]);
            assert.deepEqual(store.consultationsByRecording(false), [ consultation('c2', 'e2', false) ]);
        });

        it('keeps when a consultation ended, across a restart', async () => {
            const open = await fresh();
            const store = open();
            const endedAt = new Date(T0.getTime() + 60_000);

            store.apply([ { consultation: consultation('c1', 'e1'), kind: 'consultation' },
                { consultation: consultation('c2', 'e2'), kind: 'consultation' } ]);
            store.apply([ { consultation: { ...consultation('c1', 'e1'), endedAt }, kind: 'consultation' } ]);
            store.close();

            const loaded = open();

            assert.deepEqual(loaded.consultationsOf('e1'), [ { ...consultation('c1', 'e1'), endedAt } ]);
            assert.deepEqual(loaded.consultationsOf('e2'), [ consultation('c2', 'e2') ]);
        });

        it('reads the consultations recording now: recording and not ended, of every recorder bot or of one', async () => {
            const store = (await fresh())();
            const endedAt = new Date(T0.getTime() + 60_000);
            const onBot2 = { ...consultation('c4', 'e4'), recorderBot: 'bot-2' };

            store.apply([ { consultation: consultation('c1', 'e1'), kind: 'consultation' },
                { consultation: { ...consultation('c2', 'e2'), endedAt }, kind: 'consultation' },
                { consultation: consultation('c3', 'e3', false), kind: 'consultation' },
                { consultation: onBot2, kind: 'consultation' } ]);

            assert.deepEqual(store.consultationsRecordingNow(), [ consultation('c1', 'e1'), onBot2 ]);
            assert.deepEqual(store.consultationsRecordingNow('bot-1'), [ consultation('c1', 'e1') ]);
            assert.deepEqual(store.consultationsRecordingNow('bot-3'), []);
        });

        it('reads consultations by their ids, leaving out ids it does not know', async () => {
            const store = (await fresh())();

            store.apply([ { consultation: consultation('c1', 'e1'), kind: 'consultation' },
                { consultation: consultation('c2', 'e2'), kind: 'consultation' } ]);

            assert.deepEqual(store.consultationsByIds([ 'c2', 'nope' ]), [ consultation('c2', 'e2') ]);
            assert.deepEqual(store.consultationsByIds([]), []);
        });

        it('sweeps the consultations older than the retention period', async () => {
            const open = await fresh();
            const store = open();

            store.apply([ { consultation: consultation('c1', 'e1'), kind: 'consultation' } ]);

            assert.equal(store.sweep(new Date(T0.getTime() + 1000)).consultations, 1);
            assert.deepEqual(store.consultationsOf('e1'), []);
        });
    });
}

describe('the MariaDB schema', { skip: !testMariaDb() && 'COORDINATOR_TEST_MARIADB is not set' }, () => {
    const config = testMariaDb() as IMariaDbConfig;

    it('applies its numbered migrations at start, and a second start applies none', async () => {
        await wipeMariaDb(config);

        const first = new MariaDbStore(config);
        const second = new MariaDbStore(config);

        try {
            assert.deepEqual(first.migrationsApplied, MIGRATIONS.map(m => m.id));
            assert.deepEqual(second.migrationsApplied, []);
        } finally {
            first.close();
            second.close();
        }
    });

    it('applies only the migrations a database has not had, in order', async () => {
        await wipeMariaDb(config);

        new MariaDbStore(config).close();

        const client = new MariaDbClient(config);

        try {
            const next: IMigration = { id: MIGRATIONS.length + 1, name: 'a later release', statements: [ 'CREATE TABLE later (id INT)' ] };

            assert.deepEqual(applyMigrations(client, [ ...MIGRATIONS, next ]), [ next.id ]);
            assert.deepEqual(applyMigrations(client, [ ...MIGRATIONS, next ]), []);
        } finally {
            client.close();
        }
    });

    it('brings a database made before appointment times up to date, keeping its encounters', async () => {
        await wipeMariaDb(config);

        const client = new MariaDbClient(config);

        try {
            applyMigrations(client, MIGRATIONS.filter(m => m.id < 4));
            client.query('INSERT INTO encounters (id, hn, stage, started_at) VALUES (?, ?, ?, ?)',
                [ 'e1', 'A', 'waiting', T0.toISOString() ]);
        } finally {
            client.close();
        }

        const store = new MariaDbStore(config);

        try {
            const [ before ] = store.load().encounters;

            assert.deepEqual(store.migrationsApplied, MIGRATIONS.filter(m => m.id >= 4).map(m => m.id));
            assert.equal(before.appointmentTime, undefined);
            store.apply([ { encounter: { ...before, appointmentTime: '09:30' }, kind: 'encounter' } ]);
            assert.equal(store.load().encounters[0].appointmentTime, '09:30');
        } finally {
            store.close();
        }
    });

    it('brings a database made before consultations could end up to date, keeping its consultations', async () => {
        await wipeMariaDb(config);

        const client = new MariaDbClient(config);

        try {
            applyMigrations(client, MIGRATIONS.filter(m => m.id === 1));
            client.query('INSERT INTO consultations (id, encounter_id, recorder_bot, recording, started_at) VALUES (?, ?, ?, ?, ?)',
                [ 'c1', 'e1', 'bot-1', 1, T0.toISOString() ]);
        } finally {
            client.close();
        }

        const store = new MariaDbStore(config);
        const before = { encounterId: 'e1', id: 'c1', recorderBot: 'bot-1', recording: true, startedAt: T0 };

        try {
            assert.deepEqual(store.migrationsApplied, MIGRATIONS.filter(m => m.id > 1).map(m => m.id));
            assert.deepEqual(store.consultationsRecordingNow(), [ before ]);
            store.apply([ { consultation: { ...before, endedAt: new Date(T0.getTime() + 60_000) }, kind: 'consultation' } ]);
            assert.deepEqual(store.consultationsRecordingNow(), []);
        } finally {
            store.close();
        }
    });

    it('saves nothing of a batch that the database refuses', async () => {
        await wipeMariaDb(config);

        const store = new MariaDbStore(config);
        const a = step(initialState(), { at: T0, hn: 'x'.repeat(300), type: 'start_encounter' });
        const move = { id: 'm-1', startedAt: T0 } as unknown as IMove;

        try {
            assert.throws(() => store.apply([ { kind: 'move', move, record: newMoveRecord() },
                { encounter: a.state.encounters[0], kind: 'encounter' } ]), DatabaseError);
            assert.equal(store.loadMoveRecords().size, 0);
        } finally {
            store.close();
        }
    });
});

describe('a MariaDB call that timed out', { skip: !testMariaDb() && 'COORDINATOR_TEST_MARIADB is not set' }, () => {
    it('does not hand its late answer to the next call', () => {
        const client = new MariaDbClient(testMariaDb() as IMariaDbConfig, { callTimeoutMs: 300 });

        try {
            assert.throws(() => client.select('SELECT SLEEP(1) AS slow'), DatabaseError);

            // The database finishes the slow statement after the call gave up, so its answer is already waiting.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
            assert.deepEqual(client.select('SELECT 7 AS seven'), [ { seven: 7 } ]);
            assert.deepEqual(client.select('SELECT 8 AS eight'), [ { eight: 8 } ]);
        } finally {
            client.close();
        }
    });
});

describe('asking a MariaDB whether it holds the active place', { skip: !testMariaDb() && 'COORDINATOR_TEST_MARIADB is not set' }, () => {
    it('throws, rather than saying no, when the database cannot be asked', async () => {
        const config = testMariaDb() as IMariaDbConfig;

        await wipeMariaDb(config);

        const store = new MariaDbStore(config);

        assert.equal(store.acquireActive(), true);
        assert.equal(store.holdsActive(), true);
        store.close();
        assert.throws(() => store.holdsActive(), DatabaseError);
    });
});

describe('a MariaDB that cannot be reached', () => {
    it('refuses to open, with an error the caller can show', () => {
        assert.throws(() => new MariaDbStore({ database: 'x', host: '127.0.0.1', password: 'x', port: 1, user: 'x' }), DatabaseError);
    });
});
