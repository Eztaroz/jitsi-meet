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

const patientIn = (hn: string) => ({
    name: hn,
    occupants: [ { endpointId: `e-${hn}`, hidden: false, identity: { user: { hospital_role: 'patient', id: `p-${hn}` } } } ]
});
const staffIn = (lounge: string, id: string) => ({
    name: lounge,
    occupants: [ { endpointId: `e-${id}`, hidden: false, identity: { user: { hospital_role: 'staff', id, name: id } } } ]
});

interface IResult {
    body: any;
    status: number;
}

describe('Acting enforced on the screen API (ADR 0030)', () => {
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


    /** Views everything; acts on the given centers and stages. */
    const actingOn = (id: string, centers: string[], stages: string[]): ICoordinatorRole => ({
        acting: { centers, stages },
        id,
        name: `Role ${id}`,
        viewing: {
            centers: [ 'c1', 'c2' ],
            stages: [ 'waiting', 'registration', 'intake', 'examination', 'pharmacy', 'done' ]
        }
    });

    /** Views all and acts on nothing. */
    const VIEW_ONLY = actingOn('view-only', [], []);

    /** Acts on center one's registration only. */
    const REGISTRAR = actingOn('registrar', [ 'c1' ], [ 'registration' ]);

    /** Acts on every center, on every stage. */
    const EVERYTHING = actingOn('everything', [ 'c1', 'c2' ], [ 'waiting', 'registration', 'intake', 'examination', 'pharmacy', 'done' ]);

    describe('the actions on an encounter: its center and current stage', () => {
        let id: string;

        beforeEach(async () => {
            id = await visit('2000001', 'c1', 'a1', 'registration');
        });

        const ACTIONS: [ string, string, unknown ][] = [
            [ 'change stage', 'stage', { stage: 'intake' } ],
            [ 'mark done', 'stage', { stage: 'done' } ],
            [ 'set doctor', 'doctor', { doctor: 'Dr A' } ],
            [ 'send a questionnaire', 'questionnaires', { id: 'nope' } ],
            [ 'choose a video', 'video-choice', { stage: 'registration', video: 'nope' } ],
            [ 'play a video', 'video', { video: 'nope' } ],
            [ 'stop a video', 'video/stop', undefined ]
        ];

        for (const [ name, path, body ] of ACTIONS) {
            it(`refuses to ${name} with not_acting, naming the role, center and the current stage`, async () => {
                const { body: refused, status } = await screen(VIEW_ONLY, 'POST', `/encounters/${id}/${path}`, body);

                assert.equal(status, 403);
                assert.deepEqual(refused, { center: 'c1', error: 'not_acting', role: 'view-only', stage: 'registration' });
            });

            it(`lets a role that acts on the current stage ${name}, and the action then makes its own checks`, async () => {
                const { status } = await screen(REGISTRAR, 'POST', `/encounters/${id}/${path}`, body);

                assert.notEqual(status, 403);
            });
        }

        it('needs Acting on the stage the encounter is in, not the one it goes to', async () => {
            const toward = actingOn('toward', [ 'c1' ], [ 'intake' ]);

            assert.equal((await screen(toward, 'POST', `/encounters/${id}/stage`, { stage: 'intake' })).status, 403);
            assert.equal((await screen(REGISTRAR, 'POST', `/encounters/${id}/stage`, { stage: 'intake' })).status, 200);
        });

        it('needs the center as well as the stage', async () => {
            const other = actingOn('other-center', [ 'c2' ], [ 'registration' ]);
            const { body, status } = await screen(other, 'POST', `/encounters/${id}/doctor`, { doctor: 'Dr A' });

            assert.equal(status, 403);
            assert.equal(body.error, 'not_acting');
        });

        it('checks Acting before the action\'s own checks, so a bad request is refused not_acting', async () => {
            const { body, status } = await screen(VIEW_ONLY, 'POST', `/encounters/${id}/stage`, { stage: 'no-such-stage' });

            assert.equal(status, 403);
            assert.equal(body.error, 'not_acting');
        });

        it('keeps the 404 beyond Viewing ahead of it', async () => {
            const blind = { ...VIEW_ONLY, id: 'blind', viewing: { centers: [ 'c2' ], stages: [ 'waiting' ] } };
            const { body, status } = await screen(blind, 'POST', `/encounters/${id}/stage`, { stage: 'intake' });

            assert.equal(status, 404);
            assert.equal(body.error, 'unknown_encounter');
        });

        it('changes nothing when it refuses, and audits no stage change', async () => {
            await screen(VIEW_ONLY, 'POST', `/encounters/${id}/stage`, { stage: 'intake' });

            const { body } = await system('GET', `/encounters/${id}`);

            assert.equal(body.stage, 'registration');
            assert.equal(store.audit(50).some(e => e.kind === 'stage' && e.issuer === 'coord-view-only'), false);
        });

        it('leaves the hospital system\'s own routes without a role to check', async () => {
            assert.equal((await system('POST', `/encounters/${id}/stage`, { stage: 'intake' })).status, 200);
        });
    });

    describe('starting an encounter: waiting in the clinic\'s center', () => {
        it('refuses a role that does not act on waiting there, and starts one that does', async () => {
            const refused = await screen(REGISTRAR, 'POST', '/encounters', { center: 'c1', clinic: 'a1', hn: '2000002' });

            assert.equal(refused.status, 403);
            assert.deepEqual(refused.body, { center: 'c1', error: 'not_acting', role: 'registrar', stage: 'waiting' });

            const waitingInC1 = actingOn('w1', [ 'c1' ], [ 'waiting' ]);

            assert.equal((await screen(waitingInC1, 'POST', '/encounters', { center: 'c1', clinic: 'a1', hn: '2000002' })).status, 201);
            assert.equal((await screen(waitingInC1, 'POST', '/encounters', { center: 'c2', clinic: 'b1', hn: '2000003' })).status, 403);
        });

        it('takes the first center for a request that names none, and leaves a bad center to the action', async () => {
            assert.equal((await screen(VIEW_ONLY, 'POST', '/encounters', { hn: '2000004' })).status, 403);
            assert.equal((await screen(VIEW_ONLY, 'POST', '/encounters', { center: 'nowhere', hn: '2000004' })).status, 400);
        });
    });

    describe('starting an encounter for a patient whose open encounter is beyond Viewing', () => {
        it('does not reveal it: the encounter is as missing as any other beyond Viewing', async () => {
            await visit('2000006', 'c2', 'b1', 'intake');

            const c1Only = role('c1-only', [ 'c1' ], [ 'waiting', 'intake' ]);
            const refused = await screen(c1Only, 'POST', '/encounters', { center: 'c1', clinic: 'a1', hn: '2000006' });

            assert.equal(refused.status, 404);
            assert.deepEqual(refused.body, { error: 'unknown_encounter' });
        });

        it('still returns an open encounter that the role views', async () => {
            const id = await visit('2000007', 'c1', 'a1');
            const answer = await screen(actingOn('w1b', [ 'c1' ], [ 'waiting' ]), 'POST', '/encounters', { center: 'c1', clinic: 'a1', hn: '2000007' });

            assert.equal(answer.status, 200);
            assert.equal(answer.body.id, id);
        });
    });

    describe('a path that is not valid percent-encoding', () => {
        it('is answered with 400 by the screen\'s reopen route, not a server error', async () => {
            assert.equal((await screen(EVERYTHING, 'POST', '/encounters/%E0%A4%A/reopen')).status, 400);
        });
    });

    describe('joining a patient\'s room', () => {
        it('needs Acting on the encounter\'s center and current stage', async () => {
            await visit('2000005', 'c1', 'a1', 'registration');
            prosodyRooms = [ patientIn('2000005') ];

            const refused = await screen(VIEW_ONLY, 'POST', '/rooms/2000005/join');

            assert.equal(refused.status, 403);
            assert.deepEqual(refused.body, { center: 'c1', error: 'not_acting', role: 'view-only', stage: 'registration' });
            assert.equal((await screen(REGISTRAR, 'POST', '/rooms/2000005/join')).status, 200);
        });

        it('needs waiting in some center for a patient with no encounter and no appointment', async () => {
            prosodyRooms = [ patientIn('2000006') ];

            const refused = await screen(REGISTRAR, 'POST', '/rooms/2000006/join');

            assert.equal(refused.status, 403);
            assert.equal(refused.body.stage, 'waiting');
            assert.equal((await screen(actingOn('w2', [ 'c2' ], [ 'waiting' ]), 'POST', '/rooms/2000006/join')).status, 200);
        });

        it('needs waiting in the appointment\'s center for a patient with an appointment', async () => {
            booked = [ { clinicCode: 'B1', doctorCode: 1, hn: '2000007', name: 'Test', time: '23:00' } satisfies ITelemedAppointment ];
            await service.readTelemedAppointments();
            prosodyRooms = [ patientIn('2000007') ];

            const inC1 = actingOn('w1', [ 'c1' ], [ 'waiting' ]);

            assert.equal((await screen(inC1, 'POST', '/rooms/2000007/join')).status, 403);
            assert.equal((await screen(actingOn('w2', [ 'c2' ], [ 'waiting' ]), 'POST', '/rooms/2000007/join')).status, 200);
        });

        it('treats a room beyond Viewing as missing, whatever the Acting', async () => {
            await visit('2000008', 'c2', 'b1', 'registration');
            prosodyRooms = [ patientIn('2000008') ];

            const blind = { ...EVERYTHING, id: 'blind', viewing: { centers: [ 'c1' ], stages: [ 'waiting' ] } };
            const { body, status } = await screen(blind, 'POST', '/rooms/2000008/join');

            assert.equal(status, 404);
            assert.equal(body.error, 'unknown_room');
        });
    });

    describe('moving staff: both ends', () => {
        const move = (as: ICoordinatorRole, from: string, to: string) =>
            screen(as, 'POST', '/moves', { from: { endpointId: 'e-st1', room: from }, to: { room: to } });

        beforeEach(async () => {
            await visit('2000009', 'c1', 'a1', 'registration');
            prosodyRooms = [ patientIn('2000009'), staffIn('lounge-1', 'st1') ];
        });

        it('refuses a lounge whose station\'s center or stage the role does not act on', async () => {
            const { body, status } = await move(REGISTRAR, 'lounge-1', '2000009');

            assert.equal(status, 403);
            assert.deepEqual(body, { center: 'c1', error: 'not_acting', role: 'registrar', stage: 'intake' });
        });

        it('refuses a patient\'s room whose encounter\'s stage the role does not act on', async () => {
            const { body, status } = await move(actingOn('intake', [ 'c1' ], [ 'intake' ]), 'lounge-1', '2000009');

            assert.equal(status, 403);
            assert.equal(body.stage, 'registration');
        });

        it('lets a role that acts on both ends ask, and the action then makes its own checks', async () => {
            const both = actingOn('both', [ 'c1' ], [ 'intake', 'registration' ]);

            assert.notEqual((await move(both, 'lounge-1', '2000009')).status, 403);
            assert.notEqual((await move(both, '2000009', 'lounge-1')).status, 403);
        });

        it('leaves a room it does not know to the action', async () => {
            assert.notEqual((await move(VIEW_ONLY, 'nowhere', 'nowhere-else')).status, 403);
        });
    });

    describe('declaring or cancelling a bypass day: every center', () => {
        it('refuses a role that does not act on every center', async () => {
            const one = actingOn('one', [ 'c1' ], [ 'waiting' ]);

            for (const path of [ '/nhso/bypass', '/nhso/bypass/cancel' ]) {
                const { body, status } = await screen(one, 'POST', path);

                assert.equal(status, 403);
                assert.deepEqual(body, { center: 'c2', error: 'not_acting', role: 'one' });
            }
            assert.equal(store.audit(20).some(e => e.kind === 'nhso_bypass'), false);
        });

        it('lets a role that acts on every center, and keeps GET open to every role', async () => {
            assert.equal((await screen(EVERYTHING, 'POST', '/nhso/bypass')).status, 201);
            assert.equal((await screen(EVERYTHING, 'POST', '/nhso/bypass/cancel')).status, 200);

            const read = await screen(VIEW_ONLY, 'GET', '/nhso/bypass');

            assert.equal(read.status, 200);
        });
    });

    describe('reopening: done in the encounter\'s center', () => {
        let id: string;

        beforeEach(async () => {
            id = await visit('2000010', 'c1', 'a1', 'registration');
            assert.equal((await system('POST', `/encounters/${id}/stage`, { stage: 'done' })).status, 200);
        });

        it('refuses a role that does not act on done there, before the reopening\'s own checks', async () => {
            const { body, status } = await screen(REGISTRAR, 'POST', `/encounters/${id}/reopen`);

            assert.equal(status, 403);
            assert.deepEqual(body, { center: 'c1', error: 'not_acting', role: 'registrar', stage: 'done' });
        });

        it('reopens for a role that does', async () => {
            const { status } = await screen(actingOn('closer', [ 'c1' ], [ 'done' ]), 'POST', `/encounters/${id}/reopen`);

            assert.equal(status, 200);
        });
    });
});
