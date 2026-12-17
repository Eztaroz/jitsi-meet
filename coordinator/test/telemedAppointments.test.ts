import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { CoordinatorService } from '../src/coordinatorService.ts';
import {
    HisDayAppointments,
    HisError,
    type IDayAppointmentSource,
    type IHisConfig,
    type ITelemedAppointment
} from '../src/his.ts';
import { type ILayoutSource as ILayout } from '../src/layout.ts';
import type { Prosody } from '../src/prosody.ts';
import type { RecorderBot } from '../src/recorderBot.ts';
import { Store } from '../src/store.ts';

import { newCoordinatorService } from './serviceOver.ts';

// Every HN and name here is made up.

const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' }
});

/** 09:00 on 1 December in Bangkok, the service's time zone here. */
const MORNING = new Date('2026-12-01T02:00:00Z');
const MINUTE = 60_000;
const LAYOUT: ILayout = {
    centers: [
        { clinics: [ { hisCodes: [ 'GYN', 'GY2' ], id: 'gyn' }, { id: 'walk-in' } ], id: 'c1', stations: [] },
        { clinics: [ { hisCodes: [ 'MED' ], id: 'med' } ], id: 'c2', stations: [] }
    ]
};

/** Lets what a timer started run to its end. */
const settle = () => new Promise(resolve => setImmediate(resolve));

describe('the service keeps a copy of the day\'s telemed appointments (ADR 0026)', () => {
    let answer: () => Promise<ITelemedAppointment[]>;
    let asked: { clinicCodes: string[]; date: string; }[];
    let services: CoordinatorService[];
    let store: Store;

    const booked = (hn: string, clinicCode = 'GYN'): ITelemedAppointment =>
        ({ clinicCode, doctorCode: 205, hn, name: `Test ${hn}`, time: '09:30' });
    const source: IDayAppointmentSource = {
        dayAppointments: (clinicCodes, date) => {
            asked.push({ clinicCodes, date });

            return answer();
        }
    };

    /**
     * Makes a service on the test's store.
     *
     * @param {Object} opts - What differs from the usual.
     * @returns {CoordinatorService}
     */
    function service(
            opts: { dayAppointments?: IDayAppointmentSource; layout?: ILayout; } = { dayAppointments: source }) {
        const made = newCoordinatorService({
            auditKey: 'audit-key',
            dayAppointments: opts.dayAppointments,
            layout: opts.layout ?? LAYOUT,
            prosody: { rooms: async () => ({ rooms: [] }) } as unknown as Prosody,
            recorderBot: {} as unknown as RecorderBot,
            retentionMs: 90 * 24 * 3600_000,
            retentionSweepMs: 3600_000,
            roleMarkers: {},
            signingKey: { kid: 'k1', privateKey },
            store,
            timeZone: 'Asia/Bangkok',
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
        });

        services.push(made);

        return made;
    }

    /**
     * Collects what is logged while something runs.
     *
     * @param {Function} run - What to run.
     * @returns {Promise<string>}
     */
    async function logged(run: () => Promise<unknown>): Promise<string> {
        const lines: string[] = [];
        const write = process.stdout.write.bind(process.stdout);
        const spy = mock.method(process.stdout, 'write', (chunk: string | Uint8Array, ...rest: never[]) => {
            // The test runner writes its reports here too: only the service's JSON lines are taken.
            if (typeof chunk === 'string' && chunk.startsWith('{"time"')) {
                lines.push(chunk);

                return true;
            }

            return write(chunk, ...rest);
        });

        try {
            await run();
        } finally {
            spy.mock.restore();
        }

        return lines.join('');
    }

    beforeEach(() => {
        mock.timers.enable({ apis: [ 'Date', 'setInterval', 'setTimeout' ], now: MORNING });
        answer = async () => [ booked('9000001') ];
        asked = [];
        services = [];
        store = new Store(mkdtempSync(join(tmpdir(), 'telemed-')));
    });

    afterEach(() => {
        services.forEach(s => s.stop());
        mock.timers.reset();
        store.close();
    });

    it('reads today\'s, at every clinic\'s HIS codes, and keeps them with when they were read', async () => {
        await service().readTelemedAppointments();

        assert.deepEqual(asked, [ { clinicCodes: [ 'GYN', 'GY2', 'MED' ], date: '2026-12-01' } ]);
        assert.deepEqual(store.telemedDay('2026-12-01'),
            { appointments: [ booked('9000001') ], failed: false, readAt: MORNING });
    });

    it('reads at start and then every interval, until it stops', async () => {
        const made = service();

        made.startTelemedReads(5 * MINUTE);
        await settle();

        assert.equal(asked.length, 1);

        mock.timers.tick((5 * MINUTE) - 1);
        await settle();

        assert.equal(asked.length, 1);

        mock.timers.tick(1);
        await settle();
        mock.timers.tick(5 * MINUTE);
        await settle();

        assert.equal(asked.length, 3);

        made.stop();
        mock.timers.tick(5 * MINUTE);
        await settle();

        assert.equal(asked.length, 3);
    });

    it('does not ask again while the last read has not answered', async () => {
        let finish: (appointments: ITelemedAppointment[]) => void = () => undefined;

        answer = () => new Promise(resolve => {
            finish = resolve;
        });
        service().startTelemedReads(MINUTE);
        mock.timers.tick(MINUTE);
        await settle();

        assert.equal(asked.length, 1);
        finish([]);
    });

    it('replaces the copy at each read: a cancelled appointment goes, a new one comes', async () => {
        const made = service();

        answer = async () => [ booked('9000001'), booked('9000002', 'MED') ];
        await made.readTelemedAppointments();
        answer = async () => [ booked('9000002', 'MED'), booked('9000003') ];
        mock.timers.tick(5 * MINUTE);
        await made.readTelemedAppointments();

        assert.deepEqual(store.telemedDay('2026-12-01'), {
            appointments: [ booked('9000002', 'MED'), booked('9000003') ],
            failed: false,
            readAt: new Date(MORNING.getTime() + (5 * MINUTE))
        });
    });

    it('keeps the copy when a read fails, records the failure, and logs it without HN or name', async () => {
        const made = service();

        await made.readTelemedAppointments();
        for (const error of [ new HisError('the telemed appointments script answered 503'),
            new Error('9000001 Test 9000001') ]) {
            answer = async () => {
                throw error;
            };

            const lines = await logged(() => made.readTelemedAppointments());

            assert.match(lines, /could not read the telemed appointments/u);
            assert.doesNotMatch(lines, /9000001/u);
            assert.deepEqual(store.telemedDay('2026-12-01'),
                { appointments: [ booked('9000001') ], failed: true, readAt: MORNING });
        }
    });

    it('says the read failed, keeping the last copy, when what it read cannot be stored', async () => {
        const made = service();
        const failed = () => made.telemedToday([])?.failed;

        await made.readTelemedAppointments();
        assert.equal(failed(), false);

        const broken = mock.method(store, 'replaceTelemedDay', () => {
            throw new Error('disk full');
        });

        answer = async () => [ booked('9000002') ];
        await assert.rejects(made.readTelemedAppointments(), /disk full/u);

        assert.equal(failed(), true);
        assert.deepEqual(made.telemedToday([])?.appointments.map(a => a.hn), [ '9000001' ]);

        // The next read that is stored clears it.
        broken.mock.restore();
        await made.readTelemedAppointments();

        assert.equal(failed(), false);
    });

    it('says the read failed even when the database cannot keep that either', async () => {
        const made = service();

        mock.method(store, 'noteTelemedReadFailed', () => {
            throw new Error('disk full');
        });
        answer = async () => {
            throw new HisError('the telemed appointments script answered 503');
        };
        await assert.rejects(made.readTelemedAppointments(), /disk full/u);

        assert.equal(made.telemedToday([])?.failed, true);
    });

    it('says in the log why the HIS could not be read', async () => {
        answer = async () => {
            throw new HisError('the telemed appointments script answered 503');
        };

        const lines = await logged(() => service().readTelemedAppointments());

        assert.match(lines, /the telemed appointments script answered 503/u);
    });

    it('reads nothing without the script, or without a clinic that has HIS codes', async () => {
        const without = service({});
        const noCodes = service({
            dayAppointments: source,
            layout: { centers: [ { clinics: [ { id: 'walk-in' } ], id: 'c1', stations: [] } ] }
        });

        for (const made of [ without, noCodes ]) {
            made.startTelemedReads(MINUTE);
            await made.readTelemedAppointments();
        }
        mock.timers.tick(MINUTE);
        await settle();

        assert.deepEqual(asked, []);
        assert.deepEqual(store.telemedDay('2026-12-01'), { appointments: [], failed: false });
    });

    it('keeps nothing of a read that answers after midnight', async () => {
        // A second before midnight in Bangkok.
        mock.timers.setTime(Date.parse('2026-12-01T16:59:59Z'));
        answer = async () => {
            mock.timers.setTime(Date.parse('2026-12-01T17:00:01Z'));

            return [ booked('9000001') ];
        };

        await service().readTelemedAppointments();

        assert.deepEqual(store.telemedDay('2026-12-01'), { appointments: [], failed: false });
        assert.deepEqual(store.telemedDay('2026-12-02'), { appointments: [], failed: false });
    });

    it('deletes the day\'s copy at midnight in its time zone', async () => {
        const made = service();

        made.startDayEnds();
        await made.readTelemedAppointments();
        mock.timers.tick(Date.parse('2026-12-01T16:59:59Z') - MORNING.getTime());
        await settle();

        assert.equal(store.telemedDay('2026-12-01').appointments.length, 1);

        mock.timers.tick(1000);
        await settle();

        assert.deepEqual(store.telemedDay('2026-12-01'), { appointments: [], failed: false });
    });

    it('deletes earlier days at start and with each sweep, for a midnight it was not running', async () => {
        store.replaceTelemedDay('2026-11-30', [ booked('9000001') ], MORNING);
        store.replaceTelemedDay('2026-12-01', [ booked('9000002') ], MORNING);

        // Without the script: the settings may have been taken out since the names were read.
        service({}).startRetention();
        await settle();

        assert.deepEqual(store.telemedDay('2026-11-30'), { appointments: [], failed: false });
        assert.equal(store.telemedDay('2026-12-01').appointments.length, 1);

        store.replaceTelemedDay('2026-11-30', [ booked('9000001') ], MORNING);
        mock.timers.tick(3600_000);
        await settle();

        assert.deepEqual(store.telemedDay('2026-11-30'), { appointments: [], failed: false });
    });
});

describe('the day\'s telemed appointments script, as the service asks it (ADR 0026)', () => {
    const CONFIG: IHisConfig = {
        issuer: 'telemed-coordinator',
        secret: 'x'.repeat(32),
        timeoutMs: 1000,
        url: 'https://his-bridge.internal/telemed-appointments.php'
    };

    /**
     * A stand-in for the script.
     *
     * @param {Function} answer - What it answers.
     * @returns {Object} The fetch, and what it was asked.
     */
    function fakeScript(answer: () => Response | Promise<Response>) {
        const asked: { init?: RequestInit; url: string; }[] = [];
        const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
            asked.push({ init, url: String(input) });

            return answer();
        }) as typeof fetch;

        return { asked, fetchFn };
    }
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const answered = (appointments: unknown, date = '2026-12-01') =>
        json({ data: { appointments, date }, statusCode: 200 });
    const row = (hn: string, time: string | null, code = 'GYN') =>
        ({ 'c_doct': 205, 'code_ap': code, hn, 'pname': 'Test Patient', 'time_ap': time });

    it('posts the clinic codes with a JWT signed for the request', async () => {
        const { asked, fetchFn } = fakeScript(() => answered([]));

        await new HisDayAppointments(CONFIG, fetchFn).dayAppointments([ 'GYN', 'MED' ], '2026-12-01');

        assert.equal(asked.length, 1);
        assert.equal(asked[0].url, CONFIG.url);
        assert.equal(asked[0].init?.method, 'POST');
        assert.equal(asked[0].init?.redirect, 'error');
        assert.equal(asked[0].init?.body, '{"clinicCodes":["GYN","MED"]}');

        const headers = new Headers(asked[0].init?.headers);
        const token = headers.get('x-coordinator-token') ?? '';
        const [ header, claims, signature ] = token.split('.');

        assert.equal(headers.get('authorization'), `Bearer ${token}`);
        assert.equal(signature, createHmac('sha256', CONFIG.secret).update(`${header}.${claims}`).digest('base64url'));
        assert.equal(JSON.parse(Buffer.from(claims, 'base64url').toString()).iss, 'telemed-coordinator');
    });

    it('turns the rows into appointments, trimming codes and names, '
        + 'the earliest first and one with no time last', async () => {
        const { fetchFn } = fakeScript(() => answered([
            { 'c_doct': '7', 'code_ap': 'MED', 'hn': '9000002', 'pname': null, 'time_ap': 'เช้า' },
            { 'c_doct': 205, 'code_ap': 'GY ', 'hn': '9000001 ', 'pname': '  Test Patient  ', 'time_ap': '13:00' },
            row('9000003', '9:30-12:00')
        ]));

        assert.deepEqual(await new HisDayAppointments(CONFIG, fetchFn).dayAppointments([ 'GY' ], '2026-12-01'), [
            { clinicCode: 'GYN', doctorCode: 205, hn: '9000003', name: 'Test Patient', time: '09:30' },
            { clinicCode: 'GY', doctorCode: 205, hn: '9000001', name: 'Test Patient', time: '13:00' },
            { clinicCode: 'MED', doctorCode: 7, hn: '9000002', name: '' }
        ]);
    });

    it('fails, naming no patient, for every answer that is not the day\'s appointments', async () => {
        const answers: (() => Response | Promise<Response>)[] = [
            () => Promise.reject(new TypeError('fetch failed 9000001')),
            () => json({ message: 'unauthorized', statusCode: 401 }, 401),
            () => json({ message: 'his_unavailable', statusCode: 503 }, 503),
            () => json({ error: 'connect_error', statusCode: 500 }),
            () => new Response('<html>Warning</html>'),
            () => json({ data: { appointments: [], date: '2026-12-01' } }),
            () => json({ data: { appointments: 'none', date: '2026-12-01' }, statusCode: 200 }),
            () => answered([ 'x' ]),

            // The script's today is not the service's: what it answers is another day's patients.
            () => answered([ row('9000001', '09:00') ], '2026-11-30'),
            () => json({ data: { appointments: [] }, statusCode: 200 })
        ];

        for (const answer of answers) {
            const { fetchFn } = fakeScript(answer);

            await assert.rejects(new HisDayAppointments(CONFIG, fetchFn).dayAppointments([ 'GYN' ], '2026-12-01'),
                (error: Error) => {
                    assert.ok(error instanceof HisError);
                    assert.doesNotMatch(error.message, /9000001|Test Patient/u);

                    return true;
                });
        }
    });
});

describe('the script of the day\'s telemed appointments (ADR 0026)', () => {
    const script = readFileSync(new URL('../his-script/telemed-appointments.php', import.meta.url), 'utf8');

    it('reads only the HN, name, time, clinic and doctor of today\'s rows at checked codes, '
        + 'with a prepared statement', () => {
        const sql = (/\$TELEMED_SQL = ([^;]+);/u.exec(script)?.[1] ?? '').replace(/'\s*\.\s*'/gu, '');

        assert.ok(sql.startsWith('\'SELECT HN AS hn, PNAME AS pname, TIME_AP AS time_ap, CODE_AP AS code_ap, '
            + 'C_DOCT AS c_doct FROM Mydata.Appoint '), sql);
        assert.doesNotMatch(sql, /\*|\$/u);
        assert.match(sql, /WHERE DATE_AP = \? AND CODE_AP IN \(\{codes\}\) /u);

        // Each code is checked, up to the end of the string, before it gets near the SQL, and their number is bounded.
        assert.ok(script.includes('\'~^[0-9A-Za-z]{1,3}$~D\''));
        assert.match(script, /count\(\$codes\) > \$MAX_CLINIC_CODES/u);
        assert.match(script, /\$connect->prepare\(/u);
        assert.match(script, /SET SESSION TRANSACTION READ ONLY/u);
    });

    it('takes the day from its own clock, never from the caller', () => {
        assert.match(script, /^\$today = date\('Y-m-d'\);$/mu);
        assert.deepEqual([ ...script.matchAll(/\$input\['([A-Za-z]+)'\]/gu) ].map(m => m[1]).filter((v, i, all) =>
            all.indexOf(v) === i), [ 'clinicCodes' ]);
        assert.doesNotMatch(script, /\$_(GET|POST|REQUEST)/u);
    });

    it('logs error numbers only, and holds no secret or password', () => {
        for (const [ line ] of script.matchAll(/error_log\([^;]+;/gu)) {
            assert.doesNotMatch(line, /->error\b|->connect_error|\$codes|\$hn|\$name|\$input/u, line);
        }
        assert.match(script, /^\$JWT_SECRET = '';$/mu);
        assert.doesNotMatch(script, /passw(or)?d\s*=/iu);
    });
});

/**
 * What stands in for the host's mysql.php: a connection whose statement gives two rows and then ends as FAKE_END says,
 * with `null` as when every row has been read, or with `false` as when the connection is lost.
 */
const FAKE_MYSQL = `<?php
class FakeStatement {
    public $errno = 0;
    private $refs;
    private $left = 2;
    public function bind_param() { return true; }
    public function execute() { return true; }
    public function bind_result(&$hn, &$pname, &$time, &$code, &$doctor) {
        $this->refs = array(&$hn, &$pname, &$time, &$code, &$doctor);
    }
    public function fetch() {
        if ($this->left === 0) {
            if (getenv('FAKE_END') === 'lost') {
                $this->errno = 2013;
                return false;
            }
            return null;
        }
        $this->left--;
        $row = array('9000001', 'Test Patient', '09:30', 'GYN', 205);
        foreach ($row as $i => $value) {
            $this->refs[$i] = $value;
        }
        return true;
    }
    public function close() {}
}
class FakeConnection {
    public $errno = 0;
    public function query($sql) { return true; }
    public function prepare($sql) { return new FakeStatement(); }
}
class mysql {
    public function connectSQL($config) { return new FakeConnection(); }
    public function close_sql($connection) {}
}
`;

const NO_PHP = spawnSync('php', [ '-r', 'exit(function_exists("mysqli_report") ? 0 : 1);' ]).status !== 0
    && 'PHP with mysqli is not installed';

describe('the script of the day\'s telemed appointments, run (ADR 0026)', { skip: NO_PHP }, () => {
    const secret = 'x'.repeat(32);

    /**
     * Runs the script as the host would for a request, on a stand-in for the HIS.
     *
     * @param {string} end - How the rows end: `done` or `lost`.
     * @returns {Object} What it answered and what it logged.
     */
    function run(end: 'done' | 'lost') {
        const dir = mkdtempSync(join(tmpdir(), 'his-script-'));
        const script = readFileSync(new URL('../his-script/telemed-appointments.php', import.meta.url), 'utf8')
            .replace('$JWT_SECRET = \'\';', () => `$JWT_SECRET = '${secret}';`)

            // The command line gives a request's body on its input, which is not php://input there.
            .replace('php://input', 'php://stdin');
        const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const signed = `${part({ alg: 'HS256' })}.${
            part({ exp: Math.floor(Date.now() / 1000) + 60, iss: 'telemed-coordinator' })}`;
        const token = `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`;

        writeFileSync(join(dir, 'telemed-appointments.php'), script);
        writeFileSync(join(dir, 'config.php'),
            '<?php $CONFIGS = array(\'server\' => array(\'HIS_REPLICATION_READONLY\' => array()));');
        writeFileSync(join(dir, 'mysql.php'), FAKE_MYSQL);

        const log = join(dir, 'error.log');
        const { stdout } = spawnSync('php', [ '-d', `error_log=${log}`, join(dir, 'telemed-appointments.php') ], {
            encoding: 'utf8',
            env: { ...process.env, FAKE_END: end, HTTP_X_COORDINATOR_TOKEN: token, REQUEST_METHOD: 'POST' },
            input: '{"clinicCodes":["GYN"]}'
        });

        return {
            answer: JSON.parse(stdout) as
                { data?: { appointments: unknown[]; }; message?: string; statusCode: number; },
            logged: existsSync(log) ? readFileSync(log, 'utf8') : ''
        };
    }

    it('answers with the rows when all of them have been read', () => {
        const { answer } = run('done');

        assert.equal(answer.statusCode, 200);
        assert.equal(answer.data?.appointments.length, 2);
    });

    it('answers that the HIS cannot be read, not with part of the day, when the rows stop short', () => {
        const { answer, logged } = run('lost');

        assert.deepEqual(answer, { message: 'his_unavailable', statusCode: 503 });
        assert.match(logged, /could not read all the appointments \(2013\)/u);
        assert.doesNotMatch(logged, /9000001|Test Patient/u);
    });
});
