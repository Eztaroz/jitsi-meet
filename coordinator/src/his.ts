/**
 * Reads today's appointments from the hospital's system (HIS), read only: a patient's, whose encounter the service
 * starts when they join their own room with an appointment that day (ADR 0019), and the day's telemed appointments,
 * which the coordinator's screen shows (ADR 0026). Hospital policy keeps the service off the HIS's database, so it asks
 * scripts on a host that may read it, in `coordinator/his-script/` (ADR 0023). The HIS has no visit number, so an
 * appointment is known by its HN, date, clinic code and doctor code, the primary key of its table.
 */
import { createHmac } from 'node:crypto';

/** How long a token for the script lasts: it is signed for one request. */
export const HIS_TOKEN_TTL_SECONDS = 60;

/** Where one of the HIS's scripts is (ADR 0023). */
export interface IHisConfig {

    /** The `iss` of the tokens: the script's `$JWT_ISSUER`. */
    issuer: string;

    /** The HS256 key of the tokens the script checks: the script's `$JWT_SECRET`. */
    secret: string;

    /** How long to wait for the script's answer. */
    timeoutMs: number;

    /** The script's address. */
    url: string;
}

/** One appointment, without anything about the patient but the HN the lookup was for. */
export interface IAppointment {

    /** The HIS clinic code (`CODE_AP`). */
    clinicCode: string;

    /** The day, as `YYYY-MM-DD`. */
    date: string;

    /** The HIS doctor code (`C_DOCT`). */
    doctorCode: number;

    /** The time of day (`HH:MM`), if the HIS keeps one that can be read as a time. */
    time?: string;
}

/** What gives a patient's appointments of a day. */
export interface IAppointmentSource {

    /**
     * The patient's appointments on that day, the earliest first.
     *
     * @param {string} hn - The HN.
     * @param {string} date - The day, as `YYYY-MM-DD`.
     * @returns {Promise<IAppointment[]>}
     */
    appointments: (hn: string, date: string) => Promise<IAppointment[]>;
}

/** One of the day's telemed appointments, with whose it is (ADR 0026). */
export interface ITelemedAppointment {

    /** The HIS clinic code (`CODE_AP`). */
    clinicCode: string;

    /** The HIS doctor code (`C_DOCT`). */
    doctorCode: number;

    /** The HN. */
    hn: string;

    /** The patient's name (`PNAME`); empty when the HIS has none. */
    name: string;

    /** The time of day (`HH:MM`), if the HIS keeps one that can be read as a time. */
    time?: string;
}

/** What gives the day's telemed appointments. */
export interface IDayAppointmentSource {

    /**
     * Every appointment of that day at these clinic codes, the earliest first.
     *
     * @param {string[]} clinicCodes - The HIS clinic codes.
     * @param {string} date - The day, as `YYYY-MM-DD`.
     * @returns {Promise<ITelemedAppointment[]>}
     */
    dayAppointments: (clinicCodes: string[], date: string) => Promise<ITelemedAppointment[]>;
}

/**
 * Reads the time of day of an appointment. The HIS keeps it as text, so only what starts with hours and minutes is one:
 * of a range such as `08:00-12:00`, its start.
 *
 * @param {unknown} value - `TIME_AP`.
 * @returns {string|undefined} As `HH:MM`.
 */
function timeOfDay(value: unknown): string | undefined {
    const found = typeof value === 'string' ? /^\s*([01]?\d|2[0-3])[:.]([0-5]\d)(?!\d)/.exec(value) : null;

    return found ? `${found[1].padStart(2, '0')}:${found[2]}` : undefined;
}

/**
 * Orders appointments by the time of day read from them, one with no time last. The sort keeps the order of ties.
 *
 * @param {Object} a - One.
 * @param {Object} b - Another.
 * @returns {number}
 */
function byTime(a: { time?: string; }, b: { time?: string; }): number {
    if (a.time === b.time) {
        return 0;
    }
    if (a.time === undefined || b.time === undefined) {
        return a.time === undefined ? 1 : -1;
    }

    // Both are `HH:MM`, so the text sorts as the time does.
    return a.time < b.time ? -1 : 1;
}

/**
 * Turns the rows the script answers with, which name the HIS's columns, into appointments, the earliest first by the
 * time read from them and one with no time last. The script's own order is by `TIME_AP` as text, which puts `13:00`
 * before `9:30`; it only breaks ties here.
 *
 * @param {Object[]} rows - The rows.
 * @returns {IAppointment[]}
 */
export function appointmentsFrom(rows: Record<string, unknown>[]): IAppointment[] {
    return rows.map((row): IAppointment => {
        const time = timeOfDay(row.time_ap);

        return {
            clinicCode: String(row.code_ap ?? '').trim(),
            date: String(row.date_ap),
            doctorCode: Number(row.c_doct),
            ...time ? { time } : {}
        };
    }).sort(byTime);
}

/**
 * The key the service keeps as an encounter's visit number for an appointment: with the encounter's HN it is the
 * appointment's primary key in the HIS, and it holds no HN itself.
 *
 * @param {IAppointment} appointment - The appointment.
 * @returns {string} Such as `2026-11-25/ABC/1234`.
 */
export function appointmentKey(appointment: IAppointment): string {
    return `${appointment.date}/${appointment.clinicCode}/${appointment.doctorCode}`;
}

/**
 * Turns the rows of the day's telemed appointments into appointments, ordered as `appointmentsFrom` orders them.
 *
 * @param {Object[]} rows - The rows.
 * @returns {ITelemedAppointment[]}
 */
function telemedAppointmentsFrom(rows: Record<string, unknown>[]): ITelemedAppointment[] {
    return rows.map((row): ITelemedAppointment => {
        const time = timeOfDay(row.time_ap);

        return {
            clinicCode: String(row.code_ap ?? '').trim(),
            doctorCode: Number(row.c_doct),
            hn: String(row.hn ?? '').trim(),
            name: String(row.pname ?? '').trim(),
            ...time ? { time } : {}
        };
    }).sort(byTime);
}

/** The appointments script could not be asked, refused, or answered with something else than appointments. */
export class HisError extends Error {
    override name = 'HisError';
}

/**
 * Whether the script's answer is a list of rows.
 *
 * @param {unknown} body - The parsed answer.
 * @returns {boolean}
 */
function isRows(body: unknown): body is Record<string, unknown>[] {
    return Array.isArray(body) && body.every(row => typeof row === 'object' && row !== null && !Array.isArray(row));
}

/**
 * Signs the token of one request to the script: an HS256 JWT with `iss`, `iat` and an `exp` a minute later, and
 * nothing about the patient.
 *
 * @param {IHisConfig} config - The key and the issuer.
 * @param {Date} now - When it is signed.
 * @returns {string}
 */
export function hisToken(config: Pick<IHisConfig, 'issuer' | 'secret'>, now = new Date()): string {
    const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url');
    const iat = Math.floor(now.getTime() / 1000);
    const input = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ exp: iat + HIS_TOKEN_TTL_SECONDS, iat, iss: config.issuer })}`;

    return `${input}.${createHmac('sha256', config.secret).update(input).digest('base64url')}`;
}

/**
 * Asks one of the HIS's scripts: posts a JSON body with a token signed for this request, and gives the appointment rows
 * it answers with.
 *
 * @param {IHisConfig} config - Where the script is.
 * @param {Function} fetchFn - The fetch to use.
 * @param {string} script - What the errors call the script.
 * @param {Object} request - The body.
 * @returns {Promise<Object>} The answer's `data`, and its rows.
 * @throws {HisError} When the script cannot be asked or does not answer with appointments. The message never holds
 * anything of the request or of the answer's rows.
 */
async function askScript(config: IHisConfig, fetchFn: typeof fetch, script: string,
        request: object): Promise<{ data: Record<string, unknown>; rows: Record<string, unknown>[]; }> {
    let response: Response;
    const token = hisToken(config);

    try {
        // What is asked about goes in the body, so that no access log on the way keeps it. A redirect is refused: it
        // would carry the token to wherever it points. The token goes twice, because some PHP setups (CGI, FastCGI) do
        // not pass Authorization to the script.
        response = await fetchFn(config.url, {
            body: JSON.stringify(request),
            headers: {
                accept: 'application/json',
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                'x-coordinator-token': token
            },
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(config.timeoutMs)
        });
    } catch {
        throw new HisError(`could not reach the ${script}`);
    }
    if (!response.ok) {
        throw new HisError(`the ${script} answered ${response.status}`);
    }

    // The host's scripts answer `{statusCode, data}`, and may say 500 in the body with an HTTP 200, as its mysql.php
    // does when it cannot connect.
    const body: unknown = await response.json().catch(() => undefined);
    const answer = typeof body === 'object' && body !== null ? body as { data?: unknown; statusCode?: unknown; } : {};

    if (answer.statusCode !== 200) {
        throw new HisError(`the ${script} answered statusCode ${
            typeof answer.statusCode === 'number' ? answer.statusCode : 'none'}`);
    }

    const data = typeof answer.data === 'object' && answer.data !== null ? answer.data as Record<string, unknown> : {};
    const rows = data.appointments;

    if (!isRows(rows)) {
        throw new HisError(`the ${script} did not answer with appointments`);
    }

    return { data, rows };
}

/** Asks the appointments script on the host that may read the HIS (ADR 0023). */
export class HisAppointments implements IAppointmentSource {
    private readonly _config: IHisConfig;
    private readonly _fetch: typeof fetch;

    /**
     * Nothing is asked before the first lookup.
     *
     * @param {IHisConfig} config - Where the script is.
     * @param {Function} fetchFn - The fetch to use; tests bring their own.
     */
    constructor(config: IHisConfig, fetchFn: typeof fetch = fetch) {
        this._config = config;
        this._fetch = fetchFn;
    }

    /**
     * The patient's appointments on that day, the earliest first. The script gives today's, in its own time zone, and
     * no other day's: around midnight the two days may differ, and then there are none until the next look.
     *
     * @param {string} hn - The HN.
     * @param {string} date - The day, as `YYYY-MM-DD`.
     * @returns {Promise<IAppointment[]>}
     * @throws {HisError} When the script cannot be asked or does not answer with appointments. The message never holds
     * the HN.
     */
    async appointments(hn: string, date: string): Promise<IAppointment[]> {
        // The HN goes in the body, as everything asked about does.
        const { rows } = await askScript(this._config, this._fetch, 'appointments script', { hn });

        return appointmentsFrom(rows).filter(a => a.date === date);
    }
}

/** Asks the script for the day's telemed appointments, on the same host as the appointments script (ADR 0026). */
export class HisDayAppointments implements IDayAppointmentSource {
    private readonly _config: IHisConfig;
    private readonly _fetch: typeof fetch;

    /**
     * Nothing is asked before the first read.
     *
     * @param {IHisConfig} config - Where the script is.
     * @param {Function} fetchFn - The fetch to use; tests bring their own.
     */
    constructor(config: IHisConfig, fetchFn: typeof fetch = fetch) {
        this._config = config;
        this._fetch = fetchFn;
    }

    /**
     * Every appointment of that day at these clinic codes, the earliest first. The script gives today's, in its own
     * time zone, and says which day that is: when it is not the day asked about, as for a moment around midnight, the
     * answer is another day's patients and is refused.
     *
     * @param {string[]} clinicCodes - The HIS clinic codes.
     * @param {string} date - The day, as `YYYY-MM-DD`.
     * @returns {Promise<ITelemedAppointment[]>}
     * @throws {HisError} When the script cannot be asked or does not answer with that day's appointments. The message
     * never holds anything of a patient.
     */
    async dayAppointments(clinicCodes: string[], date: string): Promise<ITelemedAppointment[]> {
        const { data, rows }
            = await askScript(this._config, this._fetch, 'telemed appointments script', { clinicCodes });

        if (data.date !== date) {
            throw new HisError('the telemed appointments script did not answer for today');
        }

        return telemedAppointmentsFrom(rows);
    }
}
