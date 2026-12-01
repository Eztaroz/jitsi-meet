/**
 * The coordinator service's copy of the day's telemed appointments (ADR 0026): it reads them from the HIS every so
 * often, keeps them in the database for that day only, and says where each one stands.
 */
import { HisError, type IDayAppointmentSource } from './his.ts';
import { log } from './log.ts';
import { localDate, nextMidnight } from './midnight.ts';
import type { IClinic, IRoom } from './rooms.ts';
import type { IEncounter } from './rules.ts';
import type { IStore, ITelemedDay } from './store.ts';
import { type ITelemedState, telemedStates } from './telemed.ts';

/** The day's copy, with where each appointment stands now. */
export type ITelemedToday = Omit<ITelemedDay, 'appointments'> & {
    appointments: ITelemedState[];

    /** The midnight at which the day these are of ends. */
    endsAt: Date;
};

/** What the reader works with. */
export interface ITelemedReaderOptions {

    /** Every clinic: their `hisCodes` are the telemed clinic codes. */
    clinics: readonly IClinic[];

    /** The HIS. Unset, it is not read. */
    source?: IDayAppointmentSource;

    /** Where the copy is kept. */
    store: IStore;

    /** The deployment's IANA time zone, in which the day runs. */
    timeZone: string;
}

export class TelemedReader {
    private readonly _opts: ITelemedReaderOptions;
    private _watch?: NodeJS.Timeout;

    /** How often the day is read, once reading has started: the screen says it. */
    private _everyMs?: number;
    private _reading = false;

    /** The stored copy of a day, kept in memory until the next read or sweep changes it. */
    private _copy?: ITelemedDay & { day: string; };

    /**
     * The day whose last read failed, if it did. The database is told of a read the HIS failed, but it may be what
     * failed, so this remembers it too.
     */
    private _failedDay?: string;

    /**
     * Initializes the reader. It reads nothing until asked to.
     *
     * @param {ITelemedReaderOptions} opts - What it works with.
     */
    constructor(opts: ITelemedReaderOptions) {
        this._opts = opts;
    }

    /**
     * Reads the day at once and then every so often. Without the HIS's script for it, or with no clinic that has
     * `hisCodes`, nothing is read.
     *
     * @param {number} everyMs - How often.
     * @returns {void}
     */
    start(everyMs: number): void {
        if (!this._enabled()) {
            return;
        }

        const read = () => {
            this.read().catch(error =>
                log.error('could not keep the telemed appointments', { error: (error as Error).name }));
        };

        this._everyMs = everyMs;
        read();
        this._watch = setInterval(read, everyMs);
        this._watch.unref();
    }

    /**
     * Stops reading.
     *
     * @returns {void}
     */
    stop(): void {
        clearInterval(this._watch);
    }

    /**
     * Reads today's appointments at every clinic's `hisCodes`, which are the telemed ones, and replaces the copy of
     * today with them. When they cannot be read, or cannot be kept, the copy stays and the day says it failed.
     *
     * @returns {Promise<void>} Rejects when the database could not be written.
     */
    async read(): Promise<void> {
        const { source, store, timeZone } = this._opts;

        if (!source || !this._enabled() || this._reading) {
            return;
        }
        this._reading = true;
        try {
            const day = localDate(new Date(), timeZone);

            // An answer that comes after midnight is of a day that is gone: its names are not kept again.
            const stillToday = () => localDate(new Date(), timeZone) === day;
            let appointments;

            try {
                appointments = await source.dayAppointments(this._hisCodes(), day);
            } catch (error) {
                // A HisError's message never holds anything of a patient; another error's might.
                log.warn('could not read the telemed appointments from the HIS',
                    { error: (error as Error).name, reason: error instanceof HisError ? error.message : undefined });
                this._failedDay = day;
                if (stillToday()) {
                    store.noteTelemedReadFailed(day);
                }

                return;
            }
            if (stillToday()) {
                // What is read but cannot be kept never reaches the screen: that read failed too.
                this._failedDay = day;
                store.replaceTelemedDay(day, appointments, new Date());
                this._failedDay = undefined;
            }
        } finally {
            this._copy = undefined;
            this._reading = false;
        }
    }

    /**
     * Today's telemed appointments, each with where it stands, from the stored copy: the screen asks every few seconds,
     * so the database is asked only after the copy has changed. Nothing without the HIS's script for them, or with no
     * clinic that has `hisCodes`.
     *
     * @param {IEncounter[]} encounters - The encounters.
     * @param {IRoom[]} rooms - The rooms now.
     * @returns {Object|undefined} The appointments, when their day ends, when it was last read and whether the
     * last read failed.
     */
    today(encounters: readonly IEncounter[], rooms: readonly IRoom[]): ITelemedToday | undefined {
        const { clinics, store, timeZone } = this._opts;

        if (!this._enabled()) {
            return undefined;
        }

        const now = new Date();
        const day = localDate(now, timeZone);

        if (this._copy?.day !== day) {
            this._copy = { ...store.telemedDay(day), day };
        }

        const { appointments, failed, readAt } = this._copy;

        return {
            appointments: telemedStates(appointments, { clinics, encounters, now, rooms, timeZone }),
            endsAt: nextMidnight(now, timeZone),
            failed: failed || this._failedDay === day,
            readAt
        };
    }

    /**
     * How often the day is read from the HIS.
     *
     * @returns {number|undefined} In minutes; none before reading has started.
     */
    everyMinutes(): number | undefined {
        return this._everyMs === undefined ? undefined : this._everyMs / 60_000;
    }

    /**
     * Deletes the copies of every day before today, so that no patient's name is kept longer than a day (ADR 0026). It
     * runs whether or not they are still read.
     *
     * @returns {void}
     */
    deleteEarlierDays(): void {
        // An earlier day's names must not stay in memory either.
        this._copy = undefined;
        try {
            this._opts.store.deleteTelemedDaysBefore(localDate(new Date(), this._opts.timeZone));
        } catch (error) {
            // The next sweep tries again.
            log.error('could not delete the telemed appointments of earlier days', { error: (error as Error).name });
        }
    }

    /**
     * Whether the day's telemed appointments are read: there is a HIS to ask, and a clinic code to ask it for.
     *
     * @returns {boolean}
     */
    private _enabled(): boolean {
        return Boolean(this._opts.source) && this._hisCodes().length > 0;
    }

    /**
     * Every clinic's HIS clinic codes: an appointment at one of them is a telemed appointment.
     *
     * @returns {string[]}
     */
    private _hisCodes(): string[] {
        return this._opts.clinics.flatMap(c => c.hisCodes ?? []);
    }
}
