import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CoordinatorService } from '../src/coordinatorService.ts';
import {
    HisAppointments,
    HisError,
    type IAppointment,
    type IHisConfig,
    appointmentKey,
    appointmentsFrom,
    hisToken
} from '../src/his.ts';
import { localDate } from '../src/midnight.ts';
import type { Prosody } from '../src/prosody.ts';
import type { RecorderBot } from '../src/recorderBot.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import { Store } from '../src/store.ts';

import { newCoordinatorService } from './serviceOver.ts';

const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' }
});

const staff = (id: string) => ({ endpointId: `e-${id}`, hidden: false, identity: { user: { hospital_role: 'staff', id } } });
const patient = (hn: string) =>
    ({ endpointId: `e-${hn}`, hidden: false, identity: { user: { hospital_role: 'patient', id: `p-${hn}` } } });
const TIME_ZONE = 'Asia/Bangkok';

describe('a patient who joins their room with an appointment today gets an encounter (ADR 0019)', () => {
    let asked: { date: string; hn: string; }[];
    let booked: Record<string, IAppointment[]>;
    let his: { appointments: (hn: string, date: string) => Promise<IAppointment[]>; };
    let record: () => Promise<string>;
    let rooms: { name: string; occupants: unknown[]; }[];
    let service: CoordinatorService;
    let store: Store;

    const today = () => localDate(new Date(), TIME_ZONE);
    const appointment = (clinicCode: string, time?: string, doctorCode = 101): IAppointment =>
        ({ clinicCode, date: today(), doctorCode, ...time ? { time } : {} });
    const open = (hn: string) => service.state.encounters.filter(e => e.hn === hn && e.stage !== 'done');

    beforeEach(() => {
        asked = [];
        booked = {};
        rooms = [];
        record = async () => 'c-1';
        his = {
            appointments: async (hn, date) => {
                asked.push({ date, hn });

                return booked[hn] ?? [];
            }
        };
        store = new Store(mkdtempSync(join(tmpdir(), 'appointments-')));
        service = newCoordinatorService({
            appointments: { appointments: (hn, date) => his.appointments(hn, date) },
            auditKey: 'audit-key',
            layout: {
                centers: [ {
                    clinics: [ { hisCodes: [ 'GYN', 'GY2' ], id: 'gyn', pathway: 'short' }, { hisCodes: [ 'MED' ], id: 'med' } ],
                    id: 'c1',
                    pathways: [ { id: 'short', stages: [
                        { id: 'waiting', name: 'Waiting' }, { id: 'examination', name: 'Examination' }, { id: 'done', name: 'Done' }
                    ] } ],
                    stations: [ { id: 'examination', lounge: 'lounge-exam', stages: [ 'examination' ] } ]
                } ]
            },
            prosody: { rooms: async () => ({ rooms }), sendMove: async () => undefined } as unknown as Prosody,
            recorderBot: { recordRoom: () => record() } as unknown as RecorderBot,
            retentionMs: 90 * 24 * 3600_000,
            retentionSweepMs: 3600_000,
            roleMarkers: {
                patient: parseRoleMarker('user.hospital_role=patient', 'X'),
                staff: parseRoleMarker('user.hospital_role=staff', 'X')
            },
            signingKey: { kid: 'k1', privateKey },
            store,
            timeZone: TIME_ZONE,
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
        });
    });

    afterEach(() => {
        service.stop();
        store.close();
    });

    it('starts the encounter in waiting, with the appointment as visit number and its clinic\'s pathway', async () => {
        booked['1234567'] = [ appointment('GY2', '09:30', 205) ];
        rooms = [ { name: '1234567', occupants: [ patient('1234567') ] } ];

        await service.checkWaitingPatients();

        const [ encounter ] = open('1234567');

        assert.equal(encounter.stage, 'waiting');
        assert.equal(encounter.visitNumber, `${today()}/GY2/205`);
        assert.equal(encounter.clinic, 'gyn');
        assert.equal(encounter.pathway, 'short');
        assert.deepEqual(asked, [ { date: today(), hn: '1234567' } ]);
        assert.equal((await service.rooms())[0].encounterId, encounter.id);
    });

    it('puts the patient in the queue, so staff can call them', async () => {
        booked['1234567'] = [ appointment('GYN', '09:30') ];
        rooms = [ { name: '1234567', occupants: [ patient('1234567') ] } ];
        await service.checkWaitingPatients();

        const id = open('1234567')[0].id;

        await service.changeStage(id, 'examination', 'coord-1');
        await service.setDoctor(id, 'd-1', 'coord-1');
        rooms.push({ name: 'lounge-exam', occupants: [ staff('d-1') ] });

        assert.equal((await service.staffCallNext({ id: 'd-1' })).encounterId, id);
    });

    it('follows the center\'s pathway for a clinic code no clinic has', async () => {
        booked['1234567'] = [ appointment('ENT', '10:00') ];
        rooms = [ { name: '1234567', occupants: [ patient('1234567') ] } ];

        await service.checkWaitingPatients();

        const [ encounter ] = open('1234567');

        assert.equal(encounter.clinic, undefined);
        assert.equal(encounter.pathway, 'default');
        assert.equal(encounter.visitNumber, `${today()}/ENT/101`);
    });

    it('starts nothing for a patient without an appointment today, and says so on their room', async () => {
        rooms = [ { name: '7654321', occupants: [ patient('7654321') ] } ];

        await service.checkWaitingPatients();

        assert.deepEqual(open('7654321'), []);
        assert.equal((await service.rooms())[0].appointment, 'none');
    });

    it('does not ask the HIS again about a waiting patient within a minute', async () => {
        rooms = [ { name: '7654321', occupants: [ patient('7654321') ] } ];

        await service.checkWaitingPatients();
        await service.checkWaitingPatients();

        assert.equal(asked.length, 1);
    });

    it('asks again about a patient who left and came back', async () => {
        rooms = [ { name: '7654321', occupants: [ patient('7654321') ] } ];
        await service.checkWaitingPatients();
        rooms = [];
        await service.checkWaitingPatients();
        booked['7654321'] = [ appointment('MED', '13:00') ];
        rooms = [ { name: '7654321', occupants: [ patient('7654321') ] } ];

        await service.checkWaitingPatients();

        assert.equal(asked.length, 2);
        assert.equal(open('7654321')[0].clinic, 'med');
    });

    it('takes the earliest of two clinics first, and the other once the first is done', async () => {
        booked['1234567'] = [ appointment('GYN', '08:00'), appointment('MED', '13:00') ];
        rooms = [ { name: '1234567', occupants: [ patient('1234567') ] } ];
        await service.checkWaitingPatients();

        const first = open('1234567')[0];

        assert.equal(first.clinic, 'gyn');
        await service.changeStage(first.id, 'done', 'coord-1');
        rooms = [];
        await service.checkWaitingPatients();
        rooms = [ { name: '1234567', occupants: [ patient('1234567') ] } ];
        await service.checkWaitingPatients();

        const second = open('1234567')[0];

        assert.equal(second.clinic, 'med');
        assert.equal(second.visitNumber, `${today()}/MED/101`);
    });

    it('says every appointment of today has had its encounter, and starts none again', async () => {
        booked['1234567'] = [ appointment('GYN', '08:00') ];
        rooms = [ { name: '1234567', occupants: [ patient('1234567') ] } ];
        await service.checkWaitingPatients();
        await service.changeStage(open('1234567')[0].id, 'done', 'coord-1');
        rooms = [];
        await service.checkWaitingPatients();
        rooms = [ { name: '1234567', occupants: [ patient('1234567') ] } ];

        await service.checkWaitingPatients();

        assert.deepEqual(open('1234567'), []);
        assert.equal((await service.rooms())[0].appointment, 'all_seen');
    });

    it('says the HIS could not be read, and starts nothing', async () => {
        his.appointments = async () => {
            throw new Error('connect ETIMEDOUT');
        };
        rooms = [ { name: '1234567', occupants: [ patient('1234567') ] } ];

        await service.checkWaitingPatients();

        assert.deepEqual(open('1234567'), []);
        assert.equal((await service.rooms())[0].appointment, 'unreadable');
    });

    it('leaves the room without an encounter when the recorder bot cannot take it, with no flag', async () => {
        booked['1234567'] = [ appointment('GYN', '08:00') ];
        record = async () => {
            throw new Error('at capacity');
        };
        rooms = [ { name: '1234567', occupants: [ patient('1234567') ] } ];

        await service.checkWaitingPatients();

        assert.deepEqual(open('1234567'), []);
        assert.equal((await service.rooms())[0].appointment, undefined);
    });

    it('asks nothing about a room with no patient in it, a room with an encounter, or a lounge', async () => {
        await service.startEncounter('2222222');
        rooms = [
            { name: '1111111', occupants: [ staff('s-1') ] },
            { name: '2222222', occupants: [ patient('2222222') ] },
            { name: 'lounge-exam', occupants: [ staff('d-1') ] }
        ];

        await service.checkWaitingPatients();

        assert.deepEqual(asked, []);
    });

    it('reads nothing when no HIS is configured', async () => {
        const plain = newCoordinatorService({
            auditKey: 'audit-key',
            layout: { centers: [] },
            prosody: { rooms: async () => ({ rooms: [ { name: '1234567', occupants: [ patient('1234567') ] } ] }) } as unknown as Prosody,
            recorderBot: { recordRoom: async () => 'c-1' } as unknown as RecorderBot,
            retentionMs: 1,
            retentionSweepMs: 3600_000,
            roleMarkers: { patient: parseRoleMarker('user.hospital_role=patient', 'X') },
            signingKey: { kid: 'k1', privateKey },
            store: new Store(mkdtempSync(join(tmpdir(), 'appointments-plain-'))),
            timeZone: 'UTC',
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
        });

        await plain.checkWaitingPatients();

        assert.deepEqual(plain.state.encounters, []);
        assert.equal((await plain.rooms())[0].appointment, undefined);
        plain.stop();
    });
});

describe('the HIS appointments lookup', () => {
    it('reads only the appointment\'s date, time, clinic and doctor, by HN and day (the script\'s statement)', () => {
        const script = readFileSync(new URL('../his-script/appointments.php', import.meta.url), 'utf8');
        const sql = (/\$APPOINTMENTS_SQL = ([^;]+);/u.exec(script)?.[1] ?? '').replace(/'\s*\.\s*'/gu, '');

        assert.ok(sql.startsWith('\'SELECT DATE_FORMAT(DATE_AP, \\\'%Y-%m-%d\\\') AS date_ap, TIME_AP AS time_ap, '
            + 'CODE_AP AS code_ap, C_DOCT AS c_doct FROM Mydata.Appoint '), sql);
        assert.doesNotMatch(sql, /PNAME|\*/u);
        assert.match(sql, /WHERE HN = \? AND DATE_AP = \? /u);

        // The secret in the repository is empty: the filled file lives on the host only. The database's password is in
        // the host's config.php, never in the script.
        assert.match(script, /^\$JWT_SECRET = '';$/mu);
        assert.doesNotMatch(script, /passw(or)?d\s*=/iu);
    });

    it('turns rows into appointments, trimming the HIS\'s padded codes', () => {
        assert.deepEqual(appointmentsFrom([
            { c_doct: 205, code_ap: 'GY ', date_ap: '2026-11-25', time_ap: '09:30' },
            { c_doct: 7, code_ap: 'MED', date_ap: '2026-11-25', time_ap: '' }
        ]), [
            { clinicCode: 'GY', date: '2026-11-25', doctorCode: 205, time: '09:30' },
            { clinicCode: 'MED', date: '2026-11-25', doctorCode: 7 }
        ]);
    });

    it('takes the earliest by the time read, not by the HIS\'s text, and one with no time last', () => {
        const rows = [ [ 'NOTIME', 'เช้า' ], [ 'PM', '13:00' ], [ 'NULL', null ], [ 'AM', '9:30' ], [ 'RANGE', '08:00-12:00' ],
            [ 'PM2', '13:00' ] ].map(([ code, time ]) => ({ 'c_doct': 1, 'code_ap': code, 'date_ap': '2026-11-25', 'time_ap': time }));

        assert.deepEqual(appointmentsFrom(rows).map(a => a.clinicCode), [ 'RANGE', 'AM', 'PM', 'PM2', 'NOTIME', 'NULL' ]);
    });

    it('reads the time of day as HH:MM, and none from what is not a time', () => {
        const timeOf = (time: unknown) =>
            appointmentsFrom([ { c_doct: 1, code_ap: 'MED', date_ap: '2026-11-25', time_ap: time } ])[0].time;

        assert.deepEqual([ '09:30', ' 9:05 ', '13.00', '08:00-12:00', '09:00:00' ].map(timeOf),
            [ '09:30', '09:05', '13:00', '08:00', '09:00' ]);
        assert.deepEqual([ '', '   ', 'เช้า', '0900', '24:00', '09:60', null ].map(timeOf),
            Array.from({ length: 7 }, () => undefined));
    });

    it('keys an appointment by day, clinic and doctor, with no HN in it', () => {
        assert.equal(appointmentKey({ clinicCode: 'GYN', date: '2026-11-25', doctorCode: 205 }), '2026-11-25/GYN/205');
    });

    it('takes the day in the service\'s time zone', () => {
        assert.equal(localDate(new Date('2026-11-25T18:00:00Z'), 'Asia/Bangkok'), '2026-11-26');
        assert.equal(localDate(new Date('2026-11-25T16:59:59Z'), 'Asia/Bangkok'), '2026-11-25');
    });
});

describe('the appointments script, as the service asks it (ADR 0023)', () => {
    const CONFIG: IHisConfig = {
        issuer: 'telemed-coordinator',
        secret: 'x'.repeat(32),
        timeoutMs: 1000,
        url: 'https://his-bridge.internal/appointments.php'
    };

    /**
     * Checks a token as the script does, and gives its claims.
     *
     * @param {string|null} token - The token.
     * @returns {Object}
     */
    function claimsOf(token: string | null): Record<string, unknown> {
        const [ header, claims, signature ] = (token ?? '').split('.');

        assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'HS256', typ: 'JWT' });
        assert.equal(signature, createHmac('sha256', CONFIG.secret).update(`${header}.${claims}`).digest('base64url'));

        return JSON.parse(Buffer.from(claims, 'base64url').toString());
    }

    /**
     * A stand-in for the script.
     *
     * @param {Function} answer - What it answers.
     * @returns {Object} The fetch, and what it was asked.
     */
    function fakeScript(answer: () => Response | Promise<Response>) {
        const asked: { authorization: string | null; body?: string; init?: RequestInit; token: string | null; url: string; }[] = [];
        const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
            asked.push({
                authorization: new Headers(init?.headers).get('authorization'),
                body: init?.body?.toString(),
                init,
                token: new Headers(init?.headers).get('x-coordinator-token'),
                url: String(input)
            });

            return answer();
        }) as typeof fetch;

        return { asked, fetchFn };
    }
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

    // As the host's scripts answer: `{statusCode, data}`.
    const answered = (appointments: unknown) => json({ data: { appointments }, statusCode: 200 });

    it('posts the HN in the body with the secret, and reads the rows as appointments', async () => {
        const { asked, fetchFn } = fakeScript(() => answered([
            { 'c_doct': 205, 'code_ap': 'GY ', 'date_ap': '2026-11-25', 'time_ap': '09:30' },
            { 'c_doct': '7', 'code_ap': 'MED', 'date_ap': '2026-11-25', 'time_ap': null }
        ]));

        assert.deepEqual(await new HisAppointments(CONFIG, fetchFn).appointments('12/345', '2026-11-25'), [
            { clinicCode: 'GY', date: '2026-11-25', doctorCode: 205, time: '09:30' },
            { clinicCode: 'MED', date: '2026-11-25', doctorCode: 7 }
        ]);
        assert.equal(asked.length, 1);
        assert.equal(asked[0].url, CONFIG.url);
        assert.equal(asked[0].init?.method, 'POST');
        assert.equal(asked[0].init?.redirect, 'error');
        assert.equal(asked[0].body, '{"hn":"12/345"}');
        assert.equal(new Headers(asked[0].init?.headers).get('content-type'), 'application/json');
        assert.equal(asked[0].authorization, `Bearer ${asked[0].token}`);

        const claims = claimsOf(asked[0].token);

        assert.deepEqual(Object.keys(claims).sort(), [ 'exp', 'iat', 'iss' ]);
        assert.equal(claims.iss, 'telemed-coordinator');
        assert.equal(claims.exp, (claims.iat as number) + 60);
        assert.ok(Math.abs((claims.iat as number) - (Date.now() / 1000)) < 5);
    });

    it('signs a new token for every request, with its time', () => {
        assert.deepEqual(claimsOf(hisToken(CONFIG, new Date('2026-12-01T03:00:00Z'))),
            { exp: 1_796_094_060, iat: 1_796_094_000, iss: 'telemed-coordinator' });
        assert.notEqual(hisToken(CONFIG, new Date('2026-12-01T03:00:00Z')), hisToken(CONFIG, new Date('2026-12-01T03:00:01Z')));
        assert.equal(hisToken(CONFIG).includes(CONFIG.secret), false);
    });

    it('keeps only the asked day\'s, when the script\'s today is another day', async () => {
        const { fetchFn } = fakeScript(() =>
            answered([ { 'c_doct': 1, 'code_ap': 'MED', 'date_ap': '2026-11-26', 'time_ap': '' } ]));

        assert.deepEqual(await new HisAppointments(CONFIG, fetchFn).appointments('1', '2026-11-25'), []);
    });

    it('throws, without the HN, when the script cannot be reached, refuses, or answers something else', async () => {
        const answers: (() => Response | Promise<Response>)[] = [
            () => Promise.reject(new TypeError('fetch failed 1111111')),
            () => json({ message: 'unauthorized', statusCode: 401 }, 401),
            () => json({ message: 'his_unavailable', statusCode: 503 }, 503),

            // mysql.php's own answers: a failed connection says 500 with an HTTP 200, a failed query an empty 400.
            () => json({ error: 'connect_error', statusCode: 500 }),
            () => new Response('', { status: 400 }),
            () => new Response('<html>Warning</html>'),
            () => json({ data: { appointments: [] } }),
            () => json({ data: { appointments: 'none' }, statusCode: 200 }),
            () => answered([ 'x' ]),
            () => json({ appointments: [], statusCode: 200 }),
            () => json([])
        ];

        for (const answer of answers) {
            const { fetchFn } = fakeScript(answer);

            await assert.rejects(new HisAppointments(CONFIG, fetchFn).appointments('1111111', '2026-11-25'), (error: Error) => {
                assert.ok(error instanceof HisError);
                assert.equal(error.name, 'HisError');
                assert.doesNotMatch(error.message, /1111111/u);

                return true;
            });
        }
    });
});
