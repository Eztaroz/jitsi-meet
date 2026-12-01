/**
 * Reads a patient's appointments of today from the hospital's system (HIS), read only. The service starts the encounter
 * of a patient who joins their own room with an appointment that day (ADR 0019). Hospital policy keeps the service off
 * the HIS's database, so it asks a script on a host that may read it, `coordinator/his-script/appointments.php`
 * (ADR 0023). The HIS has no visit number, so an appointment is known by its HN, date, clinic code and doctor code, the
 * primary key of its table.
 */

/** Where the appointments script is (ADR 0023). */
export interface IHisConfig {

    /** The secret the script checks, sent as `X-Coordinator-Secret`: the script's `$SHARED_SECRET`. */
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
 * Turns the rows the script answers with, which name the HIS's columns, into appointments, the earliest first by the
 * time read from them and one with no time last. The script's own order is by `TIME_AP` as text, which puts `13:00`
 * before `9:30`; it only breaks ties here.
 *
 * @param {Object[]} rows - The rows.
 * @returns {IAppointment[]}
 */
export function appointmentsFrom(rows: Record<string, unknown>[]): IAppointment[] {
    const byTime = (a: IAppointment, b: IAppointment) => {
        if (a.time === b.time) {
            return 0;
        }
        if (a.time === undefined || b.time === undefined) {
            return a.time === undefined ? 1 : -1;
        }

        // Both are `HH:MM`, so the text sorts as the time does.
        return a.time < b.time ? -1 : 1;
    };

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
        let response: Response;

        try {
            // The HN goes in the body, so that no access log on the way keeps it. A redirect is refused: it would
            // carry the secret to wherever it points.
            response = await this._fetch(this._config.url, {
                body: new URLSearchParams({ hn }),
                headers: { accept: 'application/json', 'x-coordinator-secret': this._config.secret },
                method: 'POST',
                redirect: 'error',
                signal: AbortSignal.timeout(this._config.timeoutMs)
            });
        } catch {
            throw new HisError('could not reach the appointments script');
        }
        if (!response.ok) {
            throw new HisError(`the appointments script answered ${response.status}`);
        }

        const body: unknown = await response.json().catch(() => undefined);
        const rows = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).appointments : undefined;

        if (!isRows(rows)) {
            throw new HisError('the appointments script did not answer with appointments');
        }

        return appointmentsFrom(rows).filter(a => a.date === date);
    }
}
