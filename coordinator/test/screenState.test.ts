import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { CoordinatorService } from '../src/coordinatorService.ts';
import type { IAppointment, IAppointmentSource, IDayAppointmentSource, ITelemedAppointment } from '../src/his.ts';
import { signToken } from '../src/jwt.ts';
import { type ILayoutSource as ILayout } from '../src/layout.ts';
import { DatabaseError } from '../src/mariadbClient.ts';
import type { INhsoChecker } from '../src/nhso.ts';
import type { Prosody } from '../src/prosody.ts';
import type { RecorderBot } from '../src/recorderBot.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import { createScreenRoutes } from '../src/screenRoutes.ts';
import { sessionKeyFrom, signSession } from '../src/screenSession.ts';
import { Store } from '../src/store.ts';

import { newCoordinatorService } from './serviceOver.ts';

const pair = () => generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' }
});
const hospital = pair();
const own = pair();

const SESSION_KEY = sessionKeyFrom('api-secret');

const stagesOf = (...ids: string[]) => ids.map(id => ({ id, name: id.toUpperCase() }));

/** A center with a clinic that follows its own, shorter pathway and has a name, and one without a name. */
const LAYOUT: ILayout = {
    centers: [ {
        clinics: [ { id: 'gyn', name: 'นรีเวช', pathway: 'short' }, { id: 'med' } ],
        id: 'c1',
        pathways: [ { id: 'short', stages: stagesOf('waiting', 'examination', 'done') } ],
        stations: [ { id: 'examination', lounge: 'lounge-exam', stages: [ 'examination' ] } ]
    } ]
};

/** A queue entry as the screen reads it. */
interface IScreenEntry {
    appointmentTime?: string;
    clinic?: string;
    doctor?: string;
    encounterId: string;
    history: { at: string; stage: string; }[];
    hn?: string;
    pathwayStages: string[];
    startedAt: string;
}

/** The parts of the screen's state these tests read. */
interface IScreenState {
    clinics: { id: string; name: string; }[];
    examination: { doctors: Record<string, IScreenEntry[]>; unassigned: IScreenEntry[]; };
    nhso: { checked: boolean; statuses: Record<string, string>; };
    queues: Record<string, IScreenEntry[]>;
    rooms: { encounterId?: string; name: string; unqueuedSeconds?: number; }[];
    telemed?: {
        clinics: Record<string, { inRoom: number; late: number; outstanding: number; total: number; }>;
        failed: boolean;
        readAt?: string;
    };
}

/** A room as Prosody reports it, with a patient in it. */
const patientIn = (hn: string) => ({
    name: hn,
    occupants: [ { endpointId: `e-${hn}`, hidden: false, identity: { user: { hospital_role: 'patient', id: `p-${hn}` } } } ]
});

describe('the state of the coordinator screen', () => {
    let server: Server;
    let service: CoordinatorService;
    let state: () => Promise<IScreenState>;
    let read: () => Promise<Response>;
    let store: Store;

    /** Asks a route of the screen's API, signed in unless told not to. */
    let get: (route: string, signedIn?: boolean) => Promise<Response>;

    /** The rooms Prosody has open now. */
    let prosodyRooms: { name: string; occupants: unknown[]; }[];

    /**
     * Starts an encounter.
     *
     * @param {string} hn - The patient's HN.
     * @param {Object} where - The clinic, if any.
     * @returns {Promise<string>} The encounter's id.
     */
    async function start(hn: string, where: { clinic?: string; } = {}): Promise<string> {
        const { encounter, refused } = await service.startEncounter(hn, where);

        assert.equal(refused, undefined);

        return encounter?.id ?? '';
    }

    /**
     * Finds an encounter's entry in the queue of its stage.
     *
     * @param {Object} from - The state.
     * @param {string} id - The encounter's id.
     * @returns {Object}
     */
    function entryOf(from: IScreenState, id: string): IScreenEntry {
        const found = Object.values(from.queues).flat()
            .find(e => e.encounterId === id);

        assert.ok(found, `no queue has the encounter ${id}`);

        return found;
    }

    /**
     * Starts a service over a layout, and the screen's routes over it.
     *
     * @param {Object} layout - The layout.
     * @param {Object} [his] - The HIS and the rooms its patients wait in.
     * @param {Object} [his.appointments] - Gives the appointments.
     * @param {string[]} [his.patients] - The HNs of the patients waiting in their own room.
     * @param {string} [his.dir] - The store's directory, to start again on what an earlier service kept.
     * @returns {Promise<void>}
     */
    async function open(layout: ILayout, { appointments, dayAppointments,
        dir = mkdtempSync(join(tmpdir(), 'screen-state-')), nhso, patients = [] }: {
        appointments?: IAppointmentSource; dayAppointments?: IDayAppointmentSource; dir?: string; nhso?: INhsoChecker;
        patients?: string[];
    } = {}): Promise<void> {
        prosodyRooms = patients.map(patientIn);

        store = new Store(dir);
        service = newCoordinatorService({
            appointments,
            auditKey: 'audit-key',
            dayAppointments,
            layout,
            nhso,
            prosody: { rooms: async () => ({ rooms: prosodyRooms }), sendMove: async () => undefined } as unknown as Prosody,
            recorderBot: { recordRoom: async () => 'c-1' } as unknown as RecorderBot,
            retentionMs: 90 * 24 * 3600_000,
            retentionSweepMs: 3600_000,
            roleMarkers: {
                patient: parseRoleMarker('user.hospital_role=patient', 'X'),
                staff: parseRoleMarker('user.hospital_role=staff', 'X')
            },
            signingKey: { kid: 'k1', privateKey: own.privateKey },
            store,
            timeZone: 'Asia/Bangkok',
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
        });

        const handle = createScreenRoutes({
            act: async () => false,
            screen: {
                acceptedAudiences: [ 'jitsi' ],
                acceptedIssuers: [ 'chat' ],
                keyFor: async () => hospital.publicKey,
                marker: parseRoleMarker('user.hospital_role=coordinator', 'X') as never
            },
            service,
            sso: {
                accounts: store,
                authMedPsu: {
                    baseUrl: 'https://auth.example',
                    clientId: 'client-1',
                    loginPage: 'https://auth.example/auth/authorize',
                    redirectUri: 'https://meet.example/coordinator/screen/sso/callback',
                    scopes: 'profile',
                    timeoutMs: 1000
                },
                sessionKey: SESSION_KEY,
                sessionTtlMs: 3600_000
            }
        });
        const now = Math.floor(Date.now() / 1000);
        const jwt = signToken({
            claims: {
                aud: 'jitsi',
                context: { user: { hospital_role: 'coordinator', id: 'coord-1' } },
                exp: now + 3600,
                iss: 'chat',
                nbf: now - 60,
                sub: 'meet.jitsi'
            },
            kid: 'hospital/key',
            privateKey: hospital.privateKey
        });

        server = createServer((req, res) => {
            handle(req, res, req.headers.authorization?.replace('Bearer ', '')).catch(error => {
                // As the service's server answers: the error's own status and message.
                res.writeHead(error.status ?? 500, { 'content-type': 'application/json' })
                    .end(JSON.stringify({ error: error.message }));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

        const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/screen/api`;

        get = (route, signedIn = true) =>
            fetch(`${api}${route}`, signedIn ? { headers: { authorization: `Bearer ${jwt}` } } : {});
        read = () => get('/state');
        state = async () => {
            const response = await read();

            assert.equal(response.status, 200);

            return await response.json() as IScreenState;
        };
    }

    /**
     * Stops the service and the server.
     *
     * @returns {void}
     */
    function close(): void {
        server.close();
        service.stop();
        store.close();
    }

    afterEach(close);

    it('says that it is the database that cannot be asked, so that the screen can name that trouble', async () => {
        await open(LAYOUT);
        store.consultationsByRecording = () => {
            throw new DatabaseError('the database did not answer in time');
        };

        const response = await read();

        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: 'database' });
    });

    describe('who the coordinator is', () => {
        beforeEach(() => open(LAYOUT));

        /** Reads the state signed in with a session of AuthMedPSU's sign-in. */
        const stateOf = async (id: string) => {
            const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/screen/api/state`,
                { headers: { authorization: `Bearer ${signSession({ id, name: `name of ${id}` }, SESSION_KEY, 3600_000)}` } });

            assert.equal(response.status, 200);

            return (await response.json() as { coordinator: Record<string, unknown>; }).coordinator;
        };

        it('says an administrator is one, and nobody else, so that the screen shows its button to them alone', async () => {
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'admin-1' });
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'plain-1' });
            store.setCoordinatorAdministrator('admin-1', true);

            assert.deepEqual(await stateOf('admin-1'), { administrator: true, id: 'admin-1', name: 'name of admin-1' });
            assert.deepEqual(await stateOf('plain-1'), { id: 'plain-1', name: 'name of plain-1' });

            // The flag is read at each request.
            store.setCoordinatorAdministrator('admin-1', false);
            assert.deepEqual(await stateOf('admin-1'), { id: 'admin-1', name: 'name of admin-1' });
        });

        it('never says it of a coordinator who came in with the hospital issuer\'s token', async () => {
            store.addCoordinatorAccount({ addedAt: new Date(), staffId: 'coord-1' });
            store.setCoordinatorAdministrator('coord-1', true);

            assert.equal('administrator' in (await (await read()).json() as { coordinator: object; }).coordinator, false);
        });
    });

    describe('of a center with clinics', () => {
        beforeEach(() => open(LAYOUT));

        it('lists the center\'s clinics, one without a name by its id', async () => {
            assert.deepEqual((await state()).clinics, [ { id: 'gyn', name: 'นรีเวช' }, { id: 'med', name: 'med' } ]);
        });

        it('names the encounter\'s clinic on its queue entry, and none for an encounter without one', async () => {
            const gyn = await start('HN1', { clinic: 'gyn' });
            const none = await start('HN2');
            const now = await state();

            assert.equal(entryOf(now, gyn).clinic, 'gyn');
            assert.equal(entryOf(now, gyn).hn, 'HN1');
            assert.equal('clinic' in entryOf(now, none), false);
        });

        it('carries the clinic on the entries of examination\'s queues by doctor too', async () => {
            const assigned = await start('HN1', { clinic: 'gyn' });
            const unassigned = await start('HN2', { clinic: 'med' });

            await service.changeStage(assigned, 'examination', 'coord-1');
            await service.changeStage(unassigned, 'examination', 'coord-1');
            await service.setDoctor(assigned, 'd-1', 'coord-1');

            const { examination } = await state();

            assert.deepEqual(examination.doctors['d-1']?.map(e => [ e.encounterId, e.hn, e.clinic ]),
                [ [ assigned, 'HN1', 'gyn' ] ]);
            assert.deepEqual(examination.unassigned.map(e => [ e.encounterId, e.hn, e.clinic ]),
                [ [ unassigned, 'HN2', 'med' ] ]);
        });

        it('gives each entry the stages of its encounter\'s own pathway, in order', async () => {
            const short = await start('HN1', { clinic: 'gyn' });
            const usual = await start('HN2', { clinic: 'med' });
            const now = await state();

            assert.deepEqual(entryOf(now, short).pathwayStages, [ 'waiting', 'examination', 'done' ]);
            assert.deepEqual(entryOf(now, usual).pathwayStages,
                [ 'waiting', 'registration', 'intake', 'examination', 'aftercare', 'billing', 'pharmacy', 'done' ]);
        });

        it('gives each entry when its encounter started and every stage it entered, in order', async () => {
            const id = await start('HN1', { clinic: 'med' });

            await service.changeStage(id, 'intake', 'coord-1');
            await service.changeStage(id, 'examination', 'coord-1');
            await service.changeStage(id, 'intake', 'coord-1');

            const kept = service.describeEncounter(id);
            const entry = entryOf(await state(), id);

            assert.equal(entry.startedAt, kept?.startedAt.toISOString());
            assert.deepEqual(entry.history.map(h => h.stage), [ 'waiting', 'intake', 'examination', 'intake' ]);
            assert.deepEqual(entry.history,
                kept?.history.map(h => ({ at: h.at.toISOString(), stage: h.stage })));
        });

        it('carries the start and history on the entries of the queues by doctor too', async () => {
            const id = await start('HN1', { clinic: 'med' });

            await service.changeStage(id, 'examination', 'coord-1');

            const [ entry ] = (await state()).examination.unassigned;

            assert.equal(entry?.startedAt, service.describeEncounter(id)?.startedAt.toISOString());
            assert.deepEqual(entry?.history.map(h => h.stage), [ 'waiting', 'examination' ]);
        });

        it('still names the doctor of an encounter on its entry after examination', async () => {
            const assigned = await start('HN1', { clinic: 'med' });
            const unassigned = await start('HN2', { clinic: 'med' });

            await service.setDoctor(assigned, 'd-1', 'coord-1');
            await service.changeStage(assigned, 'aftercare', 'coord-1');

            const now = await state();

            assert.equal(entryOf(now, assigned).doctor, 'd-1');
            assert.equal('doctor' in entryOf(now, unassigned), false);
        });
    });

    describe('of a center without clinics', () => {
        beforeEach(() => open({ centers: [ { id: 'c1', stations: [] } ] }));

        it('lists no clinic', async () => {
            assert.deepEqual((await state()).clinics, []);
        });
    });

    describe('of patients with appointments in the HIS', () => {
        const booked: Record<string, IAppointment[]> = {
            1111111: [ { clinicCode: 'MED', date: '2026-11-26', doctorCode: 1, time: '09:30' } ],
            2222222: [ { clinicCode: 'MED', date: '2026-11-26', doctorCode: 2 } ]
        };
        const his: IAppointmentSource = { appointments: async hn => booked[hn] ?? [] };
        const idOf = (hn: string) => service.state.encounters.find(e => e.hn === hn)?.id ?? '';
        let dir: string;

        beforeEach(async () => {
            dir = mkdtempSync(join(tmpdir(), 'screen-state-'));
            await open(LAYOUT, { appointments: his, dir, patients: [ '1111111', '2222222' ] });
            await service.checkWaitingPatients();
        });

        it('gives the entry of an encounter that started from an appointment its time of day', async () => {
            assert.equal(entryOf(await state(), idOf('1111111')).appointmentTime, '09:30');
        });

        it('gives none for an appointment with no time, nor for an encounter started without one', async () => {
            const manual = await start('3333333');
            const now = await state();

            assert.equal('appointmentTime' in entryOf(now, idOf('2222222')), false);
            assert.equal('appointmentTime' in entryOf(now, manual), false);
        });

        it('keeps the time across a restart, without asking the HIS again', async () => {
            const id = idOf('1111111');

            close();
            await open(LAYOUT, { dir });

            assert.equal(entryOf(await state(), id).appointmentTime, '09:30');
        });
    });

    describe('of a patient in their own room with no encounter', () => {
        const waitedIn = async (name: string) => (await state()).rooms.find(r => r.name === name)?.unqueuedSeconds;

        beforeEach(async () => {
            mock.timers.enable({ apis: [ 'Date' ], now: Date.now() });
            await open(LAYOUT, { patients: [ '4444444' ] });
        });

        afterEach(() => mock.timers.reset());

        it('says how long they have waited, from when the service first saw them so', async () => {
            assert.equal(await waitedIn('4444444'), 0);

            mock.timers.tick(90_000);

            assert.equal(await waitedIn('4444444'), 90);
        });

        it('counts from a look of its own at the rooms, with no screen open and no HIS', async () => {
            await service.checkWaitingPatients();
            mock.timers.tick(30_000);

            assert.equal(await waitedIn('4444444'), 30);
        });

        it('says nothing of a room with an encounter, with no patient in it, or of a lounge', async () => {
            await start('4444444');
            prosodyRooms.push({ name: '5555555', occupants: [] }, patientIn('lounge-exam'));

            const { rooms } = await state();

            assert.deepEqual(rooms.map(r => [ r.name, 'unqueuedSeconds' in r ]).sort(),
                [ [ '4444444', false ], [ '5555555', false ], [ 'lounge-exam', false ] ]);
        });

        it('starts from zero once the patient has had an encounter, has left, or the service has restarted', async () => {
            await waitedIn('4444444');
            mock.timers.tick(60_000);

            const id = await start('4444444');

            await waitedIn('4444444');
            await service.changeStage(id, 'done', 'coord-1');
            assert.equal(await waitedIn('4444444'), 0);

            mock.timers.tick(60_000);
            prosodyRooms = [];
            await state();
            prosodyRooms = [ patientIn('4444444') ];
            assert.equal(await waitedIn('4444444'), 0);

            mock.timers.tick(60_000);
            close();
            await open(LAYOUT, { patients: [ '4444444' ] });
            assert.equal(await waitedIn('4444444'), 0);
        });
    });

    describe('of the telemed appointments of today (ADR 0026)', () => {
        /** 10:00 on 1 December in Bangkok. */
        const NOW = new Date('2026-12-01T03:00:00Z');
        const TELEMED_LAYOUT: ILayout = {
            centers: [ {
                clinics: [
                    { hisCodes: [ 'GYN', 'GY2' ], id: 'gyn' },
                    { hisCodes: [ 'MED' ], id: 'med' },
                    { id: 'walk-in' }
                ],
                id: 'c1',
                stations: []
            } ]
        };
        const NONE = { inRoom: 0, late: 0, outstanding: 0, total: 0 };

        let booked: ITelemedAppointment[];
        let his: IDayAppointmentSource;

        const appointment = (hn: string, clinicCode = 'GYN', time: string | null = '11:00'): ITelemedAppointment =>
            ({ clinicCode, doctorCode: 205, hn, name: `Test ${hn}`, ...time ? { time } : {} });

        /**
         * Opens the screen and has the service read the day's appointments.
         *
         * @param {string[]} [patients] - The HNs of the patients waiting in their own room.
         * @returns {Promise<void>}
         */
        async function openAndRead(patients: string[] = []): Promise<void> {
            await open(TELEMED_LAYOUT, { dayAppointments: his, patients });
            await service.readTelemedAppointments();
        }

        const figuresByClinic = async () => (await state()).telemed?.clinics;

        beforeEach(() => {
            mock.timers.enable({ apis: [ 'Date' ], now: NOW });
            booked = [];
            his = { dayAppointments: async () => booked };
        });

        afterEach(() => mock.timers.reset());

        it('counts the appointments of each clinic, all outstanding while nobody has come, and says when they '
            + 'were read', async () => {
            booked = [ appointment('9000001'), appointment('9000002', 'GY2'), appointment('9000003', 'MED') ];
            await openAndRead();

            assert.deepEqual((await state()).telemed, {
                clinics: {
                    'gyn': { ...NONE, outstanding: 2, total: 2 },
                    'med': { ...NONE, outstanding: 1, total: 1 },
                    'walk-in': NONE
                },
                failed: false,
                readAt: NOW.toISOString()
            });
        });

        it('does not count an appointment as outstanding once its encounter started by hand at its '
            + 'clinic', async () => {
            booked = [ appointment('abc1'), appointment('9000002') ];
            await openAndRead();

            // The HN as a room's name is written, whatever its case.
            await start('ABC1', { clinic: 'gyn' });

            assert.deepEqual((await state()).telemed?.clinics.gyn, { ...NONE, outstanding: 1, total: 2 });
        });

        it('counts the encounter started from the appointment as serving it', async () => {
            booked = [ appointment('9000001', 'GY2') ];
            await open(TELEMED_LAYOUT, {
                appointments: {
                    appointments: async () =>
                        [ { clinicCode: 'GY2', date: '2026-12-01', doctorCode: 205, time: '11:00' } ]
                },
                dayAppointments: his,
                patients: [ '9000001' ]
            });
            await service.readTelemedAppointments();
            await service.checkWaitingPatients();

            assert.deepEqual((await state()).telemed?.clinics.gyn, { ...NONE, total: 1 });
        });

        it('serves both of a patient\'s appointments at one clinic with one encounter', async () => {
            booked = [ appointment('9000001', 'GYN', '09:00'), appointment('9000001', 'GY2', '14:00') ];
            await openAndRead();
            await start('9000001', { clinic: 'gyn' });

            assert.deepEqual((await state()).telemed?.clinics.gyn, { ...NONE, total: 2 });
        });

        it('does not serve an appointment with an encounter at another clinic, or at none', async () => {
            booked = [ appointment('9000001'), appointment('9000002') ];
            await openAndRead();
            await start('9000001', { clinic: 'med' });
            await start('9000002');

            assert.deepEqual((await state()).telemed?.clinics.gyn, { ...NONE, outstanding: 2, total: 2 });
        });

        it('does not serve an appointment with an encounter of another day, even one still open', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead();

            // 23:59 the day before, in the service's time zone.
            mock.timers.setTime(Date.parse('2026-11-30T16:59:00Z'));
            await start('9000001', { clinic: 'gyn' });
            mock.timers.setTime(NOW.getTime());

            assert.deepEqual((await state()).telemed?.clinics.gyn, { ...NONE, outstanding: 1, total: 1 });
        });

        /** Where the service says each appointment stands; the screen's state carries only the counts. */
        const standing = async () => service.telemedToday(await service.rooms())?.appointments
            .map(({ hn, lateMinutes, stage, status }) => [ hn, status, stage, lateMinutes ]);

        it('tells apart not in their room yet, in their room, in a stage and done', async () => {
            booked = [ appointment('9000001'), appointment('9000002'), appointment('9000003'), appointment('9000004') ];
            await openAndRead([ '9000002', '9000003' ]);
            await service.changeStage(await start('9000003', { clinic: 'gyn' }), 'intake', 'coord-1');
            await service.changeStage(await start('9000004', { clinic: 'gyn' }), 'done', 'coord-1');

            assert.deepEqual((await state()).telemed?.clinics.gyn,
                { inRoom: 1, late: 0, outstanding: 2, total: 4 });
            assert.deepEqual(await standing(), [
                [ '9000001', 'absent', undefined, undefined ],
                [ '9000002', 'in_room', undefined, undefined ],
                [ '9000003', 'serving', 'intake', undefined ],
                [ '9000004', 'done', undefined, undefined ]
            ]);
        });

        it('counts a patient in their room with an encounter at another clinic only as in their room', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead([ '9000001' ]);
            await start('9000001', { clinic: 'med' });

            assert.deepEqual((await state()).telemed?.clinics.gyn, { inRoom: 1, late: 0, outstanding: 1, total: 1 });
        });

        it('marks an outstanding appointment late from 30 minutes past its time, and none without a time', async () => {
            // It is 10:00.
            booked = [
                appointment('9000001', 'GYN', '09:30'),
                appointment('9000002', 'GYN', '09:31'),
                appointment('9000003', 'GYN', '08:00'),
                appointment('9000004', 'GYN', '08:00'),
                appointment('9000005', 'GYN', null)
            ];
            await openAndRead([ '9000003' ]);
            await start('9000004', { clinic: 'gyn' });

            assert.deepEqual((await state()).telemed?.clinics.gyn, { inRoom: 1, late: 2, outstanding: 4, total: 5 });
            assert.deepEqual((await standing())?.map(([ hn, , , lateMinutes ]) => [ hn, lateMinutes ]), [
                [ '9000001', 30 ],
                [ '9000002', undefined ],
                [ '9000003', 120 ],
                [ '9000004', undefined ],
                [ '9000005', undefined ]
            ]);

            mock.timers.tick(60_000);

            assert.equal((await state()).telemed?.clinics.gyn.late, 3);
        });

        it('takes the clinic of a code the HIS writes in another case, and leaves out a code no clinic '
            + 'has', async () => {
            booked = [ appointment('9000001', 'gy2'), appointment('9000002', 'XXX') ];
            await openAndRead();

            assert.deepEqual(await figuresByClinic(),
                { 'gyn': { ...NONE, outstanding: 1, total: 1 }, 'med': NONE, 'walk-in': NONE });
        });

        it('names no patient in the state\'s summary', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead();

            assert.doesNotMatch(JSON.stringify((await state()).telemed), /9000001|Test/u);
        });

        it('keeps the figures of the last copy, and says so, when the HIS cannot be read', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead();
            await state();
            his.dayAppointments = async () => {
                throw new Error('down');
            };
            mock.timers.tick(5 * 60_000);
            await service.readTelemedAppointments();

            const { telemed } = await state();

            assert.equal(telemed?.failed, true);
            assert.equal(telemed?.readAt, NOW.toISOString());
            assert.equal(telemed?.clinics.gyn.total, 1);
        });

        it('follows each new read', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead();
            await state();
            booked = [ appointment('9000001'), appointment('9000002') ];
            await service.readTelemedAppointments();

            assert.equal((await state()).telemed?.clinics.gyn.total, 2);
        });

        it('shows nothing of yesterday\'s copy once the day has turned', async () => {
            // 23:59 in the service's time zone.
            mock.timers.setTime(Date.parse('2026-12-01T16:59:00Z'));
            booked = [ appointment('9000001') ];
            await openAndRead();
            await state();
            mock.timers.tick(2 * 60_000);

            assert.deepEqual((await state()).telemed,
                { clinics: { 'gyn': NONE, 'med': NONE, 'walk-in': NONE }, failed: false });
        });

        it('carries no summary without the script for it, or without a clinic that has HIS codes', async () => {
            await open(TELEMED_LAYOUT);

            assert.equal('telemed' in await state(), false);

            close();
            await open(LAYOUT, { dayAppointments: his });

            assert.equal('telemed' in await state(), false);
        });
    });

    describe('the list of the telemed appointments of today (ADR 0026)', () => {
        /** 10:00 on 1 December in Bangkok. */
        const NOW = new Date('2026-12-01T03:00:00Z');
        const LIST_LAYOUT: ILayout = {
            centers: [ {
                clinics: [ { hisCodes: [ 'GYN' ], id: 'gyn' }, { hisCodes: [ 'MED' ], id: 'med' } ],
                id: 'c1',
                stations: []
            } ]
        };

        let booked: ITelemedAppointment[];
        let his: IDayAppointmentSource;

        const appointment = (hn: string, clinicCode = 'GYN', time: string | null = '11:00'): ITelemedAppointment =>
            ({ clinicCode, doctorCode: 205, hn, name: `Test ${hn}`, ...time ? { time } : {} });

        /**
         * Opens the screen and has the service read the day's appointments.
         *
         * @param {string[]} [patients] - The HNs of the patients waiting in their own room.
         * @returns {Promise<void>}
         */
        async function openAndRead(patients: string[] = []): Promise<void> {
            await open(LIST_LAYOUT, { dayAppointments: his, patients });
            await service.readTelemedAppointments();
        }

        /**
         * Asks for the list, as the screen does while its popup is open.
         *
         * @param {string} [clinic] - The clinic followed; every clinic without it.
         * @returns {Promise<Object>}
         */
        async function list(clinic = '') {
            const response = await get(`/telemed?clinic=${clinic}`);

            assert.equal(response.status, 200);

            return await response.json() as {
                appointments: Record<string, unknown>[]; endsInMs: number; everyMinutes?: number; failed: boolean;
                readAt?: string;
            };
        }

        beforeEach(() => {
            mock.timers.enable({ apis: [ 'Date' ], now: NOW });
            booked = [];
            his = { dayAppointments: async () => booked };
        });

        afterEach(() => mock.timers.reset());

        it('names each patient with their appointment and where it stands, and says when the day was '
            + 'read', async () => {
            booked = [ appointment('9000001', 'GYN', '09:00'), appointment('9000002', 'MED', null) ];
            await openAndRead();

            assert.deepEqual(await list(), {
                appointments: [
                    {
                        clinic: 'gyn',
                        doctorCode: 205,
                        hn: '9000001',
                        lateMinutes: 60,
                        name: 'Test 9000001',
                        status: 'absent',
                        time: '09:00'
                    },
                    { clinic: 'med', doctorCode: 205, hn: '9000002', name: 'Test 9000002', status: 'absent' }
                ],
                endsInMs: 14 * 3600_000,
                failed: false,
                readAt: NOW.toISOString()
            });
        });

        it('keeps to the clinic asked for, in the order the day was read', async () => {
            booked = [ appointment('9000001', 'MED'), appointment('9000002'), appointment('9000003', 'MED', null) ];
            await openAndRead();

            assert.deepEqual((await list('med')).appointments.map(a => a.hn), [ '9000001', '9000003' ]);
            assert.deepEqual((await list('gyn')).appointments.map(a => a.hn), [ '9000002' ]);
            assert.deepEqual((await list()).appointments.map(a => a.hn), [ '9000001', '9000002', '9000003' ]);
        });

        it('says how long until the day of its names is over, for the screen to drop them then', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead();

            mock.timers.tick(5 * 60_000);

            // Midnight in Bangkok is 14 hours after the 10:00 the day was read at.
            assert.equal((await list()).endsInMs, (14 * 3600_000) - (5 * 60_000));
        });

        it('says how often the HIS is read', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead();
            service.startTelemedReads(10 * 60_000);

            assert.equal((await list()).everyMinutes, 10);
        });

        it('keeps the last copy, and says the read failed, when the HIS cannot be read', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead();
            his.dayAppointments = async () => {
                throw new Error('down');
            };
            mock.timers.tick(5 * 60_000);
            await service.readTelemedAppointments();

            const { appointments, failed, readAt } = await list();

            assert.deepEqual([ appointments.length, failed, readAt ], [ 1, true, NOW.toISOString() ]);
        });

        /** Each appointment's HN, status and the card the screen can take the coordinator to. */
        const cards = async (clinic = '') => (await list(clinic)).appointments
            .map(({ card, hn, status }) => [ hn, status, card ]);

        it('gives no card to a patient who is not in their room and has no encounter', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead();

            assert.deepEqual(await cards(), [ [ '9000001', 'absent', undefined ] ]);
        });

        it('gives a patient waiting in their room with no encounter the card of that room', async () => {
            // The HN as the HIS writes it may differ in case from the room's name.
            booked = [ appointment('ABC1') ];
            await openAndRead([ 'abc1' ]);

            assert.deepEqual(await cards(), [ [ 'ABC1', 'in_room', { room: 'abc1' } ] ]);
        });

        it('gives the card of the encounter that serves the appointment, with its stage', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead();

            const id = await start('9000001', { clinic: 'gyn' });

            assert.deepEqual(await cards(), [ [ '9000001', 'serving', { encounterId: id } ] ]);
            assert.equal((await list()).appointments[0].stage, 'waiting');
        });

        it('gives the card of an open encounter at another clinic, whether or not the patient is in their '
            + 'room', async () => {
            booked = [ appointment('9000001'), appointment('9000002') ];
            await openAndRead([ '9000001' ]);

            const first = await start('9000001', { clinic: 'med' });
            const second = await start('9000002', { clinic: 'med' });

            assert.deepEqual(await cards('gyn'), [
                [ '9000001', 'in_room', { encounterId: first } ],
                [ '9000002', 'absent', { encounterId: second } ]
            ]);
        });

        it('gives a done appointment the card its patient has now, if any', async () => {
            booked = [ appointment('9000001'), appointment('9000002'), appointment('9000003') ];
            await openAndRead([ '9000001', '9000003' ]);
            for (const hn of [ '9000001', '9000002', '9000003' ]) {
                await service.changeStage(await start(hn, { clinic: 'gyn' }), 'done', 'coord-1');
            }

            const again = await start('9000003', { clinic: 'med' });

            assert.deepEqual(await cards(), [
                [ '9000001', 'done', { room: '9000001' } ],
                [ '9000002', 'done', undefined ],
                [ '9000003', 'done', { encounterId: again } ]
            ]);
        });

        it('sends a done appointment to its card in the done lane while it can be reopened', async () => {
            booked = [ appointment('9000001'), appointment('9000002') ];
            await openAndRead([ '9000001', '9000002' ]);

            const first = await start('9000001', { clinic: 'gyn' });

            await start('9000002', { clinic: 'gyn' });
            await service.changeStage(first, 'done', 'coord-1');

            const listed = (await list()).appointments;

            assert.deepEqual(listed.map(a => [ a.hn, a.status, a.doneCard ]), [
                [ '9000001', 'done', { encounterId: first } ],
                [ '9000002', 'serving', undefined ]
            ]);
        });

        it('requires a signed-in coordinator', async () => {
            booked = [ appointment('9000001') ];
            await openAndRead();

            const response = await get('/telemed', false);

            assert.equal(response.status, 401);
            assert.doesNotMatch(await response.text(), /9000001|Test/u);
        });

        it('is not there while the appointments are not read', async () => {
            await open(LIST_LAYOUT);

            assert.equal((await get('/telemed')).status, 404);
        });
    });

    it('shows no NHSO authentication while there is no NHSO API to ask, only a declared bypass day', async () => {
        await open(LAYOUT);

        const id = await start('1111111');

        assert.deepEqual((await state()).nhso, { bypass: null, checked: false, statuses: {} });
        // The hospital's API still says that the status cannot be checked.
        assert.deepEqual(service.nhsoStatuses(), { [id]: 'unavailable' });

        await service.declareBypass('coordinator-1');
        assert.deepEqual((await state()).nhso.statuses, { [id]: 'bypassed' });
    });

    it('shows each NHSO authentication where there is an NHSO API', async () => {
        await open(LAYOUT, { nhso: { authenticated: async () => false } });

        const id = await start('2222222');
        const { nhso } = await state();

        assert.equal(nhso.checked, true);
        assert.equal(Object.keys(nhso.statuses).join(), id);
    });
});
