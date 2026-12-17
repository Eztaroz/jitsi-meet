/**
 * What the coordinator screen's API sends of the encounters, rooms and figures: only what lies within the role's Viewing
 * (ADR 0030). The whole layout's names are sent anyway, so that the screen can draw what lies outside the role as locked.
 */
import type { ITelemedState } from './telemed.ts';
import { sameRoom } from './rooms.ts';
import type { IRoom } from './rooms.ts';
import type { IEncounter } from './rules.ts';
import type { ITeam } from './teams.ts';
import type { Viewing } from './viewing.ts';

/** The ids of the encounters a role covers, asked of an encounter's id. */
export function coveredIds(encounters: readonly IEncounter[], view: Viewing): Set<string> {
    return new Set(encounters.filter(e => view.covers(e)).map(e => e.id));
}

/**
 * Keeps the entries of a queue whose encounter is covered.
 *
 * @param {Object[]} entries - The entries.
 * @param {Set<string>} covered - The covered encounters' ids.
 * @returns {Object[]}
 */
export function coveredEntries<T extends { encounterId: string; }>(entries: readonly T[], covered: ReadonlySet<string>): T[] {
    return entries.filter(e => covered.has(e.encounterId));
}

/**
 * Whether a patient's room, which has no encounter, is one the role sees: with an appointment today, when `waiting` is
 * viewed in the appointment's center; with none, when `waiting` is viewed in some center.
 *
 * @param {IRoom} room - The room.
 * @param {ITelemedState[]} appointments - Today's telemed appointments, with the clinic each is at.
 * @param {Viewing} view - What the role sees.
 * @param {Function} centerOfClinic - The center of a clinic.
 * @param {string[]} centers - Every center's id.
 * @returns {boolean}
 */
export function seesUnqueued(room: IRoom, appointments: readonly ITelemedState[], view: Viewing,
        centerOfClinic: (clinic: string) => string | undefined, centers: readonly string[]): boolean {
    const own = appointments.filter(a => sameRoom(a.hn, room.name));

    return own.length
        ? own.some(a => view.sees(centerOfClinic(a.clinic), 'waiting'))
        : centers.some(c => view.sees(c, 'waiting'));
}

/**
 * The rooms a role sees: the patients' rooms of the encounters it covers, the lounges of the stations it sees, and the
 * rooms of patients in no queue it sees.
 *
 * @param {IRoom[]} rooms - The rooms now.
 * @param {Object} options - Options.
 * @param {ITelemedState[]} options.appointments - Today's telemed appointments.
 * @param {string[]} options.centers - Every center's id.
 * @param {Function} options.centerOfClinic - The center of a clinic.
 * @param {Set<string>} options.covered - The covered encounters' ids.
 * @param {Viewing} options.view - What the role sees.
 * @returns {IRoom[]}
 */
export function seenRooms(rooms: readonly IRoom[], { appointments, centerOfClinic, centers, covered, view }: {
    appointments: readonly ITelemedState[];
    centerOfClinic: (clinic: string) => string | undefined;
    centers: readonly string[];
    covered: ReadonlySet<string>;
    view: Viewing;
}): IRoom[] {
    return rooms.filter(room => {
        if (room.kind === 'lounge') {
            return room.station !== undefined && view.seesStation(room.station);
        }

        return room.encounterId
            ? covered.has(room.encounterId)
            : seesUnqueued(room, appointments, view, centerOfClinic, centers);
    });
}

/**
 * The teams of the stations a role sees in full; the others by id only.
 *
 * @param {ITeam[]} teams - The teams.
 * @param {Viewing} view - What the role sees.
 * @param {Set<string>} covered - The covered encounters' ids.
 * @returns {Object[]}
 */
export function seenTeams(teams: readonly ITeam[], view: Viewing, covered: ReadonlySet<string>) {
    return teams.map(team => view.seesStation(team.id)
        ? { ...team, busy: team.busy.filter(b => !b.encounterId || covered.has(b.encounterId)) }
        : { id: team.id });
}

/**
 * Takes from a telemed appointment the card and stage of an encounter the role does not cover: the appointment follows
 * its center alone, but where its patient is now does not.
 *
 * @param {ITelemedState} appointment - The appointment.
 * @param {Set<string>} covered - The covered encounters' ids.
 * @param {boolean} seesWaiting - Whether `waiting` is viewed in the appointment's center, for a patient's own room's card.
 * @returns {ITelemedState}
 */
export function seenAppointment(appointment: ITelemedState, covered: ReadonlySet<string>, seesWaiting: boolean): ITelemedState {
    const { card, doneCard, stage, ...rest } = appointment;
    const keep = !appointment.encounterId || covered.has(appointment.encounterId);

    return {
        ...rest,
        ...card && (('encounterId' in card) ? covered.has(card.encounterId) : seesWaiting) ? { card } : {},
        ...doneCard && covered.has(doneCard.encounterId) ? { doneCard } : {},
        ...stage !== undefined && keep ? { stage } : {}
    };
}
