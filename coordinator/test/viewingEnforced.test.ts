import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createApi } from '../src/api.ts';
import { CoordinatorService } from '../src/coordinatorService.ts';
import type { IDayAppointmentSource, ITelemedAppointment } from '../src/his.ts';
import type { ILayoutSource as ILayout } from '../src/layout.ts';
import type { Prosody } from '../src/prosody.ts';
import type { RecorderBot } from '../src/recorderBot.ts';
import type { ICoordinatorRole } from '../src/roles.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import { Store } from '../src/store.ts';

import { sessionsOver, signedInWithRole } from './coordinatorAccess.ts';
import { newCoordinatorService } from './serviceOver.ts';

const pair = () => generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' }
});
const hospital = pair();
const own = pair();

const SECRET = 'system-secret';

/** Two centers, each with a clinic and a station; the default pathway, which has `intake` and `examination`. */
const LAYOUT: ILayout = {
    centers: [
        {
            clinics: [ { hisCodes: [ 'A1' ], id: 'a1', name: 'Clinic A1' } ],
            id: 'c1',
            name: 'Center one',
            stations: [ { id: 's1', lounge: 'lounge-1', name: 'Station one', stages: [ 'intake' ] } ]
        },
        {
            clinics: [ { hisCodes: [ 'B1' ], id: 'b1', name: 'Clinic B1' } ],
            id: 'c2',
            name: 'Center two',
            stations: [ { id: 's2', lounge: 'lounge-2', name: 'Station two', stages: [ 'intake' ] } ]
        }
    ]
};

const role = (id: string, centers: string[], viewing: string[], acting = viewing): ICoordinatorRole => ({
    acting: { centers, stages: acting },
    id,
    name: id,
    viewing: { centers, stages: viewing }
});

/** Sees center one's waiting and registration, and done; not intake or examination. */
const LIMITED = role('limited', [ 'c1' ], [ 'waiting', 'registration', 'done' ]);

/** The same without done. */
const NO_DONE = role('no-done', [ 'c1' ], [ 'waiting', 'registration' ]);

/** Sees center two's everything but done. */
const CENTER_TWO = role('two', [ 'c2' ], [ 'waiting', 'registration', 'intake', 'examination' ]);

const patientIn = (hn: string) => ({
    name: hn,
    occupants: [ { endpointId: `e-${hn}`, hidden: false, identity: { user: { hospital_role: 'patient', id: `p-${hn}` } } } ]
});
const staffIn = (lounge: string, id: string) => ({
    name: lounge,
    occupants: [ { endpointId: `e-${id}`, hidden: false, identity: { user: { hospital_role: 'staff', id, name: id } } } ]
});

/** What the tests read of an item of a list in the screen's answers. */
interface IItem {
    averageSeconds?: number | null;
    encounterId?: string;
    free?: unknown[];
    hn?: string;
    id?: string;
    kind?: string;
    name?: string;
    origin?: string;
    stations?: IItem[];
}

interface IResult {
    body: any;
    status: number;
}

describe('Viewing enforced on the screen API (ADR 0030)', () => {
    let base: string;
    let booked: ITelemedAppointment[];
    let prosodyRooms: unknown[];
    let server: Server;
    let service: CoordinatorService;
    let store: Store;

    beforeEach(() => {
        booked = [];
        prosodyRooms = [];
        store = new Store(mkdtempSync(join(tmpdir(), 'viewing-')));
        service = newCoordinatorService({
            auditKey: 'audit-key',
            dayAppointments: { dayAppointments: async () => booked } as IDayAppointmentSource,
            layout: LAYOUT,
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
        server = createApi({
            screen: {
                acceptedAudiences: [ 'jitsi' ],
                acceptedIssuers: [ 'chat' ],
                keyFor: async () => hospital.publicKey,
                marker: parseRoleMarker('user.hospital_role=coordinator', 'X') as never
            },
            secret: SECRET,
            service,
            sessions: sessionsOver(store)
        });

        return new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => {
            base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            resolve();
        }));
    });

    afterEach(() => {
        service.stop();
        server.close();
        server.closeAllConnections();
        store.close();
    });

    async function screen(as: ICoordinatorRole, method: string, path: string, body?: unknown): Promise<IResult> {
        const response = await fetch(`${base}/screen/api${path}`, {
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: { authorization: `Bearer ${signedInWithRole(store, `coord-${as.id}`, { role: as })}`, 'content-type': 'application/json' },
            method
        });

        return { body: await response.json(), status: response.status };
    }

    async function system(method: string, path: string, body?: unknown): Promise<IResult> {
        const response = await fetch(`${base}${path}`, {
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
            method
        });

        return { body: await response.json(), status: response.status };
    }

    /** Starts an encounter and puts it in a stage. */
    async function visit(hn: string, center: string, clinic: string, stage = 'waiting'): Promise<string> {
        const { body } = await system('POST', '/encounters', { center, clinic, hn });

        if (stage !== 'waiting') {
            assert.equal((await system('POST', `/encounters/${body.id}/stage`, { stage })).status, 200);
        }

        return body.id;
    }

    const queued = (state: { queues: Record<string, { encounterId: string; }[]>; }): string[] =>
        Object.values(state.queues as Record<string, { encounterId: string; }[]>).flat().map(e => e.encounterId);

    describe('/state', () => {
        let inViewing: string;
        let wrongStage: string;
        let wrongCenter: string;

        beforeEach(async () => {
            inViewing = await visit('1000001', 'c1', 'a1', 'registration');
            wrongStage = await visit('1000002', 'c1', 'a1', 'intake');
            wrongCenter = await visit('1000003', 'c2', 'b1', 'registration');
            prosodyRooms = [ patientIn('1000001'), patientIn('1000002'), patientIn('1000003'), staffIn('lounge-1', 'st1'),
                staffIn('lounge-2', 'st2') ];
        });

        it('carries only the encounters whose center and stage are viewed, in queues, statuses and rooms', async () => {
            const { body, status } = await screen(LIMITED, 'GET', '/state');

            assert.equal(status, 200);
            assert.deepEqual(queued(body), [ inViewing ]);
            assert.deepEqual(Object.keys(body.nhso.statuses).filter(id => id !== inViewing), []);
            assert.deepEqual(body.rooms.filter((r: IItem) => r.kind === 'patient').map((r: IItem) => r.name), [ '1000001' ]);
            assert.doesNotMatch(JSON.stringify(body), /1000002|1000003/u);
            assert.equal(body.role.id, 'limited');
        });

        it('keeps the whole layout\'s names, centers, clinics, stations and stages, beyond Viewing too', async () => {
            const { body } = await screen(LIMITED, 'GET', '/state');

            assert.deepEqual(body.centers.map((c: IItem) => [ c.id, c.name, c.stations?.map((s: IItem) => s.name) ]),
                [ [ 'c1', 'Center one', [ 'Station one' ] ], [ 'c2', 'Center two', [ 'Station two' ] ] ]);
            assert.deepEqual(body.clinics.map((c: IItem) => c.name), [ 'Clinic A1', 'Clinic B1' ]);
            assert.ok(body.stages.some((s: IItem) => s.id === 'pharmacy'));
        });

        it('sends the teams of stations beyond Viewing by id only, and their lounges not at all', async () => {
            const limited = (await screen(role('c1-intake', [ 'c1' ], [ 'waiting', 'intake' ]), 'GET', '/state')).body;

            assert.deepEqual(limited.teams.find((t: IItem) => t.id === 's2'), { id: 's2' });
            assert.equal(limited.teams.find((t: IItem) => t.id === 's1').free.length, 1);
            assert.deepEqual(limited.rooms.filter((r: IItem) => r.kind === 'lounge').map((r: IItem) => r.name), [ 'lounge-1' ]);

            const noIntake = (await screen(LIMITED, 'GET', '/state')).body;

            assert.deepEqual(noIntake.teams.find((t: IItem) => t.id === 's1'), { id: 's1' });
        });

        it('sends no done lane to a role that does not view done, and the done encounters of its center to one that does', async () => {
            assert.equal((await system('POST', `/encounters/${inViewing}/stage`, { stage: 'done' })).status, 200);
            assert.equal((await system('POST', `/encounters/${wrongStage}/stage`, { stage: 'done' })).status, 200);
            assert.equal((await system('POST', `/encounters/${wrongCenter}/stage`, { stage: 'done' })).status, 200);

            assert.deepEqual((await screen(LIMITED, 'GET', '/state')).body.done.map((d: IItem) => d.encounterId).sort(),
                [ inViewing, wrongStage ].sort());
            assert.deepEqual((await screen(NO_DONE, 'GET', '/state')).body.done, []);
        });

        it('sends the moves in flight only when an end of them is a room the role sees', async () => {
            const move = (endpointId: string, from: string, to: string) =>
                system('POST', '/moves', { from: { endpointId, room: from }, to: { room: to } });

            assert.notEqual((await move('e-st2', 'lounge-2', '1000003')).status, 400);
            assert.notEqual((await move('e-st1', 'lounge-1', '1000001')).status, 400);

            const { moves } = (await screen(LIMITED, 'GET', '/state')).body;

            assert.deepEqual(moves.map((m: IItem) => m.origin), [ 'lounge-1' ]);
        });

        it('says nothing of the playing videos and sent questionnaires of encounters beyond Viewing', async () => {
            const { body } = await screen(CENTER_TWO, 'GET', '/state');

            assert.deepEqual(queued(body), [ wrongCenter ]);
            assert.deepEqual(body.questionnaires.sent, {});
            assert.deepEqual(body.videos, []);
        });
    });

    describe('a route that names an encounter', () => {
        let outside: string;
        let inside: string;

        beforeEach(async () => {
            inside = await visit('2000001', 'c1', 'a1', 'registration');
            outside = await visit('2000002', 'c2', 'b1', 'registration');
        });

        for (const [ name, path, body ] of [
            [ 'change the stage', 'stage', { stage: 'intake' } ],
            [ 'set the doctor', 'doctor', { doctor: 'dr' } ],
            [ 'send a questionnaire', 'questionnaires', { questionnaire: 'x' } ],
            [ 'play a video', 'video', {} ],
            [ 'stop a video', 'video/stop', {} ],
            [ 'choose a video', 'video-choice', { stage: 'waiting', video: 'v' } ],
            [ 'reopen', 'reopen', undefined ]
        ] as [ string, string, unknown ][]) {
            it(`answers 404 unknown_encounter beyond Viewing, before any other check: ${name}`, async () => {
                // A body that would be refused as malformed is never read.
                const { body: answer, status } = await screen(LIMITED, 'POST', `/encounters/${outside}/${path}`, body ?? 'junk');

                assert.equal(status, 404);
                assert.deepEqual(answer, { error: 'unknown_encounter' });
            });
        }

        it('answers beyond-stage encounters as missing, and a missing one the same way', async () => {
            const stage = await visit('2000003', 'c1', 'a1', 'intake');

            assert.equal((await screen(LIMITED, 'POST', `/encounters/${stage}/stage`, { stage: 'registration' })).status, 404);
            assert.equal((await screen(LIMITED, 'POST', '/encounters/no-such/stage', { stage: 'registration' })).status, 404);
        });

        it('still serves an encounter within Viewing', async () => {
            assert.equal((await screen(LIMITED, 'POST', `/encounters/${inside}/stage`, { stage: 'waiting' })).status, 200);
        });

        it('leaves the encounter as it was', async () => {
            await screen(LIMITED, 'POST', `/encounters/${outside}/stage`, { stage: 'intake' });

            assert.equal(service.state.encounters.find(e => e.id === outside)?.stage, 'registration');
        });
    });

    describe('reopening', () => {
        it('names the clinic and stage of the open encounter in the way, and its id only when the role covers it', async () => {
            const done = await visit('3000001', 'c1', 'a1');

            assert.equal((await system('POST', `/encounters/${done}/stage`, { stage: 'done' })).status, 200);
            await visit('3000001', 'c2', 'b1', 'intake');

            const limited = await screen(LIMITED, 'POST', `/encounters/${done}/reopen`);

            assert.equal(limited.status, 409);
            assert.deepEqual(limited.body, { clinic: 'b1', error: 'hn_has_open_encounter', stage: 'intake' });

            const wide = await screen(role('wide', [ 'c1', 'c2' ], [ 'waiting', 'intake', 'done' ]), 'POST', `/encounters/${done}/reopen`);

            assert.equal(wide.status, 409);
            assert.equal(typeof wide.body.encounterId, 'string');
        });
    });

    describe('/today', () => {
        it('counts only what is viewed: done only where done is viewed, stages beyond Viewing null', async () => {
            const a = await visit('4000001', 'c1', 'a1');
            const b = await visit('4000002', 'c2', 'b1');

            await system('POST', `/encounters/${a}/stage`, { stage: 'registration' });
            await system('POST', `/encounters/${a}/stage`, { stage: 'done' });
            await system('POST', `/encounters/${b}/stage`, { stage: 'done' });

            const seen = (await screen(LIMITED, 'GET', '/today')).body;

            assert.equal(seen.started, 1);
            assert.equal(seen.done, 1);
            assert.equal(seen.stages.find((s: IItem) => s.id === 'intake').averageSeconds, null);
            assert.notEqual(seen.stages.find((s: IItem) => s.id === 'waiting').averageSeconds, null);

            const blind = (await screen(NO_DONE, 'GET', '/today')).body;

            assert.equal(blind.done, 0);
            assert.equal(blind.averageSeconds, undefined);
            assert.equal(blind.started, 1);
        });
    });

    describe('/telemed', () => {
        const appointment = (hn: string, clinicCode: string): ITelemedAppointment =>
            ({ clinicCode, doctorCode: 1, hn, name: `Test ${hn}`, time: '23:00' });

        beforeEach(async () => {
            booked = [ appointment('5000001', 'A1'), appointment('5000002', 'B1') ];
            await service.readTelemedAppointments();
        });

        it('lists and counts the appointments of the role\'s centers alone', async () => {
            const state = (await screen(LIMITED, 'GET', '/state')).body;

            assert.deepEqual(Object.keys(state.telemed.clinics), [ 'a1' ]);

            const list = (await screen(LIMITED, 'GET', '/telemed')).body;

            assert.deepEqual(list.appointments.map((a: IItem) => a.hn), [ '5000001' ]);
        });

        it('answers 404 for a clinic of a center beyond Viewing', async () => {
            assert.equal((await screen(LIMITED, 'GET', '/telemed?clinic=b1')).status, 404);
            assert.equal((await screen(LIMITED, 'GET', '/telemed?clinic=a1')).status, 200);
        });

        it('takes the stage and card of an encounter beyond Viewing off the appointment', async () => {
            await visit('5000001', 'c1', 'a1', 'intake');
            await service.readTelemedAppointments();

            const [ listed ] = (await screen(LIMITED, 'GET', '/telemed')).body.appointments;

            assert.equal(listed.stage, undefined);
            assert.equal(listed.card, undefined);
        });
    });
});
