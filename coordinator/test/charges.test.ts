import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

// Every HN, number and amount here is made up.

const script = readFileSync(new URL('../his-script/charges.php', import.meta.url), 'utf8');

describe('the script of a patient\'s unpaid charges (ADR 0028)', () => {
    it('reads six columns of the unpaid rows of one HN, up to today, with a prepared statement', () => {
        const sql = (/\$CHARGES_SQL = ([^;]+(?:\\'[^;]+)*);/u.exec(script)?.[1] ?? '')
            .replace(/'\s*\.\s*'/gu, '')
            .replace(/\\'/gu, '\'');

        assert.ok(sql.startsWith('\'SELECT SENDDATE AS senddate, C_OPD AS c_opd, C_DOCT AS c_doct, DOCNO AS docno, '
            + 'SER_CODE AS ser_code, MONEY AS money FROM OPD.Allmoney '), sql);
        assert.doesNotMatch(sql, /\*|\$/u);
        assert.match(sql, /WHERE HN = \? AND PAY = 'N' AND SENDDATE >= \? AND SENDDATE <= \? /u);
        assert.match(script, /\$connect->prepare\(\$CHARGES_SQL\)/u);
        assert.match(script, /bind_param\('sss', \$hn, \$from, \$today\)/u);
        assert.match(script, /SET SESSION TRANSACTION READ ONLY/u);
        assert.ok(script.includes('\'~^[0-9A-Za-z/.-]{1,32}$~D\''));
    });

    it('takes its days from its own clock and reads nothing else from the caller', () => {
        assert.match(script, /^\$today = date\('Y-m-d'\);$/mu);
        assert.deepEqual([ ...script.matchAll(/\$input\['([A-Za-z]+)'\]/gu) ].map(m => m[1]).filter((v, i, all) =>
            all.indexOf(v) === i), [ 'hn', 'days' ]);
        assert.doesNotMatch(script, /\$_(GET|POST|REQUEST)/u);
    });

    it('logs error numbers only, and holds no secret or password', () => {
        for (const [ line ] of script.matchAll(/error_log\([^;]+;/gu)) {
            assert.doesNotMatch(line, /->error\b|->connect_error|\$hn|\$input|\$docNo|\$money/u, line);
        }
        assert.match(script, /^\$JWT_SECRET = '';$/mu);
        assert.doesNotMatch(script, /passw(or)?d\s*=/iu);
    });
});

/**
 * What stands in for the host's mysql.php: a connection whose statement gives three rows, among them one of a day to
 * come, and then ends as FAKE_END says. It writes the values bound to the statement to FAKE_LOG.
 */
const FAKE_MYSQL = `<?php
class FakeStatement {
    public $errno = 0;
    private $refs;
    private $rows = array(
        array('2026-12-14', 'GYN', '205', 'D-1', 'S01', '350.00'),
        array('2026-12-15', 'MED ', null, 'D-2', '', '120.50'),
        array('2999-01-01', 'MED', '7', 'D-3', 'S09', '99.00')
    );
    public function bind_param() { file_put_contents(getenv('FAKE_LOG'), json_encode(func_get_args())); return true; }
    public function execute() { return true; }
    public function bind_result(&$a, &$b, &$c, &$d, &$e, &$f) {
        $this->refs = array(&$a, &$b, &$c, &$d, &$e, &$f);
    }
    public function fetch() {
        if (count($this->rows) === 0) {
            if (getenv('FAKE_END') === 'lost') {
                $this->errno = 2013;
                return false;
            }
            return null;
        }
        foreach (array_shift($this->rows) as $i => $value) {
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

const SECRET = 'x'.repeat(32);
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/**
 * Signs a JWT as the payment service would, unless the test spoils it.
 *
 * @param {Object} header - The header.
 * @param {Object} claims - The claims.
 * @param {string} secret - The key.
 * @returns {string}
 */
function sign(header: object, claims: object, secret = SECRET) {
    const signed = `${part(header)}.${part(claims)}`;

    return `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`;
}

/**
 * A day in the script's time zone, `back` days before today.
 *
 * @param {number} back - How many days.
 * @returns {string} YYYY-MM-DD.
 */
function day(back: number) {
    const [ y, m, d ] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date())
        .split('-').map(Number);

    return new Date(Date.UTC(y, m - 1, d - back)).toISOString().slice(0, 10);
}

interface IAnswer {
    data?: { charges: Array<Record<string, unknown>>; };
    message?: string;
    statusCode: number;
}

/**
 * Runs the script as the host would for a request, on a stand-in for the HIS.
 *
 * @param {Object} options - The request: its body, its token, and how the rows end.
 * @returns {Object} What it answered, what it logged, and what was bound to the statement.
 */
function run(options: { body?: string; end?: 'done' | 'lost'; token?: string; } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'his-charges-'));
    const copy = script
        .replace('$JWT_SECRET = \'\';', () => `$JWT_SECRET = '${SECRET}';`)

        // The command line gives a request's body on its input, which is not php://input there.
        .replace('php://input', 'php://stdin');
    const token = options.token ?? sign({ alg: 'HS256' }, { exp: Math.floor(Date.now() / 1000) + 60,
        iss: 'payment-service' });

    writeFileSync(join(dir, 'charges.php'), copy);
    writeFileSync(join(dir, 'config.php'),
        '<?php $CONFIGS = array(\'server\' => array(\'HIS_REPLICATION_READONLY\' => array()));');
    writeFileSync(join(dir, 'mysql.php'), FAKE_MYSQL);

    const log = join(dir, 'error.log');
    const bound = join(dir, 'bound.json');
    const { stdout } = spawnSync('php', [ '-d', `error_log=${log}`, join(dir, 'charges.php') ], {
        encoding: 'utf8',
        env: { ...process.env, FAKE_END: options.end ?? 'done', FAKE_LOG: bound, HTTP_X_COORDINATOR_TOKEN: token,
            REQUEST_METHOD: 'POST' },
        input: options.body ?? '{"hn":"9000001"}'
    });

    return {
        answer: JSON.parse(stdout) as IAnswer,
        bound: existsSync(bound) ? JSON.parse(readFileSync(bound, 'utf8')) as string[] : null,
        logged: existsSync(log) ? readFileSync(log, 'utf8') : ''
    };
}

describe('the script of a patient\'s unpaid charges, run (ADR 0028)', { skip: NO_PHP }, () => {
    it('answers with the six fields of each row, trimmed and typed, and never a day to come', () => {
        const { answer } = run();

        assert.equal(answer.statusCode, 200);
        assert.deepEqual(answer.data?.charges, [
            { clinic: 'GYN', docNo: 'D-1', doctor: 205, money: 350, sendDate: '2026-12-14', serviceCode: 'S01' },
            { clinic: 'MED', docNo: 'D-2', doctor: null, money: 120.5, sendDate: '2026-12-15', serviceCode: null }
        ]);
    });

    it('binds the HN and a week back to today, when the request does not say', () => {
        assert.deepEqual(run().bound?.slice(1), [ '9000001', day(7), day(0) ]);
    });

    it('binds the days it is asked for, and cuts more than 31 to 31', () => {
        assert.deepEqual(run({ body: '{"hn":"9000001","days":3}' }).bound?.slice(2), [ day(3), day(0) ]);
        assert.deepEqual(run({ body: '{"hn":"9000001","days":31}' }).bound?.slice(2), [ day(31), day(0) ]);
        assert.deepEqual(run({ body: '{"hn":"9000001","days":32}' }).bound?.slice(2), [ day(31), day(0) ]);
        assert.deepEqual(run({ body: '{"hn":"9000001","days":100000}' }).bound?.slice(2), [ day(31), day(0) ]);
    });

    it('refuses days that are not a whole number from 1, before it reads', () => {
        for (const days of [ '0', '-3', '1.5', '"7"', 'true', '[]' ]) {
            const { answer, bound } = run({ body: `{"hn":"9000001","days":${days}}` });

            assert.deepEqual(answer, { message: 'bad_days', statusCode: 400 }, days);
            assert.equal(bound, null);
        }
    });

    it('refuses an HN that is not the HIS\'s shape, before it reads', () => {
        const bodies = [ '{}', '{"hn":""}', '{"hn":5}', '{"hn":"1 OR 1=1"}', '{"hn":"9000\\n001"}',
            `{"hn":"${'1'.repeat(33)}"}`, '{"hn":["9000001"]}', 'not json' ];

        for (const body of bodies) {
            const { answer, bound } = run({ body });

            assert.deepEqual(answer, { message: 'bad_hn', statusCode: 400 }, body);
            assert.equal(bound, null);
        }
        assert.equal(run({ body: '{"hn":"12/56-7.8"}' }).answer.statusCode, 200);
    });

    it('refuses a token with another alg, a bad signature, a wrong iss, an expired exp or a long life', () => {
        const now = Math.floor(Date.now() / 1000);
        const claims = { exp: now + 60, iss: 'payment-service' };
        const tokens = {
            'a lifetime over five minutes': sign({ alg: 'HS256' }, { ...claims, exp: now + 3600 }),
            'a wrong iss': sign({ alg: 'HS256' }, { ...claims, iss: 'someone-else' }),
            'a wrong secret': sign({ alg: 'HS256' }, claims, 'y'.repeat(32)),
            'alg HS512': sign({ alg: 'HS512' }, claims),
            'alg none': `${part({ alg: 'none' })}.${part(claims)}.`,
            'an expired exp': sign({ alg: 'HS256' }, { ...claims, exp: now - 3600 }),
            'no exp': sign({ alg: 'HS256' }, { iss: 'payment-service' }),
            'no token': ''
        };

        for (const [ why, token ] of Object.entries(tokens)) {
            const { answer, bound, logged } = run({ token });

            assert.deepEqual(answer, { message: 'unauthorized', statusCode: 401 }, why);
            assert.equal(bound, null, why);
            assert.doesNotMatch(logged, /9000001/u);
        }
    });

    it('answers that the HIS cannot be read, not with part of the charges, when the rows stop short', () => {
        const { answer, logged } = run({ end: 'lost' });

        assert.deepEqual(answer, { message: 'his_unavailable', statusCode: 503 });
        assert.match(logged, /could not read all the charges \(2013\)/u);
        assert.doesNotMatch(logged, /9000001|D-1/u);
    });
});
