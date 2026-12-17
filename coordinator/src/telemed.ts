/**
 * Today's telemed appointments as the coordinator's screen shows them (ADR 0026): where each one stands, from the
 * encounters and the rooms, and the figures of each clinic.
 */
import { type ITelemedAppointment, appointmentKey } from './his.ts';
import { lastMidnight, localDate } from './midnight.ts';
import { DONE } from './pathways.ts';
import { backendSafeRoomName } from './roomName.ts';
import type { IClinic, IRoom } from './rooms.ts';
import type { IEncounter } from './rules.ts';

/** How far past its time an outstanding appointment is late. */
const LATE_MINUTES = 30;

/**
 * Where an appointment stands: its encounter is done, or open in a stage; or, outstanding, its patient waits in their
 * own room without an encounter at the clinic, or is not in their room yet.
 */
export type TelemedStatus = 'absent' | 'done' | 'in_room' | 'serving';

/**
 * The card of the screen's board that stands for a patient now: their open encounter's card in a queue, or, with no
 * encounter, the card of their own room among the patients in no queue.
 */
export type TelemedCard = { encounterId: string; } | { room: string; };

/** One of today's telemed appointments, with the clinic it is at and where it stands. */
export interface ITelemedState extends ITelemedAppointment {

    /** The patient's card on the board, if they have one, whatever the status. */
    card?: TelemedCard;

    /** The id of the clinic whose `hisCodes` have the appointment's clinic code. */
    clinic: string;

    /** The done encounter's card in the done lane, for a `done` appointment that can still be reopened (ADR 0032). */
    doneCard?: { encounterId: string; };

    /** The encounter that serves the appointment, if one does. */
    encounterId?: string;

    /** Whether the patient is in their own room now, whatever the status. */
    inRoom: boolean;

    /** How many minutes past its time, once an outstanding appointment with a time is late. */
    lateMinutes?: number;

    /** The stage of the open encounter, while `serving`. */
    stage?: string;
    status: TelemedStatus;
}

/** A clinic's appointments of today. */
export interface ITelemedFigures {

    /** The outstanding ones whose patient waits in their own room. */
    inRoom: number;
    late: number;
    outstanding: number;
    total: number;
}

/**
 * Finds the clinic of an appointment's clinic code. The HIS may match the codes it was sent whatever their case, and
 * answer with a code as it writes it: one no clinic has exactly is looked for again without case.
 *
 * @param {IClinic[]} clinics - The clinics.
 * @param {string} code - The HIS clinic code.
 * @returns {IClinic|undefined}
 */
function clinicOfCode(clinics: readonly IClinic[], code: string): IClinic | undefined {
    const lower = code.toLowerCase();

    return clinics.find(c => c.hisCodes?.includes(code))
        ?? clinics.find(c => c.hisCodes?.some(own => own.toLowerCase() === lower));
}

/**
 * Reads a time of day as minutes from midnight.
 *
 * @param {string} time - As `HH:MM`.
 * @returns {number}
 */
function minutesOfDay(time: string): number {
    const [ hours, minutes ] = time.split(':').map(Number);

    return (hours * 60) + minutes;
}

/**
 * Whether an appointment is outstanding: no encounter at its clinic serves it.
 *
 * @param {ITelemedState} state - Where it stands.
 * @returns {boolean}
 */
export function isOutstanding({ status }: Pick<ITelemedState, 'status'>): boolean {
    return status === 'absent' || status === 'in_room';
}

/**
 * Says where each of today's telemed appointments stands. One whose clinic code no clinic has any more is left out: it
 * is no longer a telemed appointment.
 *
 * @param {ITelemedAppointment[]} appointments - The day's appointments, as read.
 * @param {Object} options - Options.
 * @param {IClinic[]} options.clinics - The clinics.
 * @param {IEncounter[]} options.encounters - The encounters.
 * @param {Date} options.now - When.
 * @param {IRoom[]} options.rooms - The rooms now.
 * @param {string} options.timeZone - The deployment's IANA time zone, in which the day runs.
 * @returns {ITelemedState[]} In the order of the appointments.
 */
export function telemedStates(appointments: readonly ITelemedAppointment[],
        { clinics, encounters, now, rooms, timeZone }: {
            clinics: readonly IClinic[];
            encounters: readonly IEncounter[];
            now: Date;
            rooms: readonly IRoom[];
            timeZone: string;
        }): ITelemedState[] {
    const start = lastMidnight(now, timeZone).getTime();
    const day = localDate(now, timeZone);
    const minutesNow = Math.floor((now.getTime() - start) / 60_000);
    const present = new Map(rooms
        .filter(r => r.kind === 'patient' && r.open && r.occupants.some(o => o.role === 'patient'))
        .map(r => [ backendSafeRoomName(r.name), r.name ]));
    const todays = new Map<string, IEncounter[]>();
    const unfinished = new Map<string, IEncounter[]>();

    for (const encounter of encounters) {
        const key = backendSafeRoomName(encounter.hn);

        if (encounter.startedAt.getTime() >= start) {
            todays.set(key, [ ...todays.get(key) ?? [], encounter ]);
        }

        // An encounter still open from an earlier day is in a queue too.
        if (encounter.stage !== DONE) {
            unfinished.set(key, [ ...unfinished.get(key) ?? [], encounter ]);
        }
    }

    return appointments.flatMap((appointment): ITelemedState[] => {
        const clinic = clinicOfCode(clinics, appointment.clinicCode);

        if (!clinic) {
            return [];
        }

        // An encounter started from this very appointment serves it too: it names no clinic when the HIS writes the
        // code in another case than the configuration does.
        const key = appointmentKey({ ...appointment, date: day });
        const patient = backendSafeRoomName(appointment.hn);
        const serving = todays.get(patient)?.filter(e => e.clinic === clinic.id || e.visitNumber === key) ?? [];

        // An encounter started again after one that is done says where the appointment stands now.
        const encounter = serving.find(e => e.stage !== DONE) ?? serving[0];
        // The queue card to go to is that of the encounter serving the appointment while it is open, else of one at its
        // clinic, else of any. A patient with no open encounter has a card only while they wait in their room.
        const open = unfinished.get(patient) ?? [];
        const queued = open.find(e => e === encounter) ?? open.find(e => e.clinic === clinic.id) ?? open[0];
        const room = present.get(patient);
        const card: TelemedCard | undefined = queued ? { encounterId: queued.id }
            : room === undefined ? undefined : { room };
        const where = { ...appointment, ...card ? { card } : {}, clinic: clinic.id, inRoom: room !== undefined };

        if (encounter) {
            const served = { ...where, encounterId: encounter.id };

            // A done encounter can be reopened until midnight, from its card in the screen's done lane (ADR 0032).
            const reopenable = encounter.stage === DONE && !encounter.unfinished ? { doneCard: { encounterId: encounter.id } } : {};

            return [ encounter.stage === DONE
                ? { ...served, ...reopenable, status: 'done' }
                : { ...served, stage: encounter.stage, status: 'serving' } ];
        }

        const outstanding: ITelemedState = { ...where, status: where.inRoom ? 'in_room' : 'absent' };
        const late = appointment.time === undefined ? 0 : minutesNow - minutesOfDay(appointment.time);

        return [ late >= LATE_MINUTES ? { ...outstanding, lateMinutes: late } : outstanding ];
    });
}

/**
 * Counts each clinic's appointments. The figures name no patient.
 *
 * @param {ITelemedState[]} states - Where each appointment stands.
 * @param {IClinic[]} clinics - The clinics, each of which gets figures.
 * @returns {Object} The figures by clinic id.
 */
export function telemedFigures(states: readonly ITelemedState[],
        clinics: readonly Pick<IClinic, 'id'>[]): Record<string, ITelemedFigures> {
    return Object.fromEntries(clinics.map(({ id }) => {
        const own = states.filter(s => s.clinic === id);

        const outstanding = own.filter(isOutstanding);

        return [ id, {
            inRoom: outstanding.filter(s => s.status === 'in_room').length,
            late: outstanding.filter(s => s.lateMinutes !== undefined).length,
            outstanding: outstanding.length,
            total: own.length
        } ];
    }));
}
