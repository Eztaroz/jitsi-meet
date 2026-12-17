/**
 * What a coordinator role needs to act (ADR 0030): Acting is a list of centers times a list of stage ids, within Viewing.
 * Each action of the screen's API needs Acting on the center and stage of what it acts on; this says, for a request,
 * whether the role has it.
 *
 * It looks at the request only: the action's own checks run after it.
 */
import type { IncomingMessage } from 'node:http';

import type { CoordinatorService } from './coordinatorService.ts';
import { readJson } from './http.ts';
import { DONE, resolvePathway } from './pathways.ts';
import type { ICoordinatorRole } from './roles.ts';
import { type IRoom, sameRoom, stationOfLounge } from './rooms.ts';
import { seesUnqueued } from './screenView.ts';
import { Viewing } from './viewing.ts';

/** Within Viewing but beyond Acting: the center and stage the role lacks, as far as there is one. */
export interface INotActing {
    center?: string;
    stage?: string;
}

/** What a request needs of the role. */
export interface IActingRefusal {

    /**
     * `not_acting` for the 403; `unknown_room` for a room beyond Viewing, and `unknown_encounter` for an open encounter
     * beyond Viewing, which is as missing as an encounter is.
     */
    error: 'not_acting' | 'unknown_encounter' | 'unknown_room';
    missing?: INotActing;
}

/** The encounter routes of the screen that act, and so need Acting on the encounter's center and current stage. */
const ENCOUNTER_ACTIONS = /^\/encounters\/([^/]+)\/(?:doctor|questionnaires|stage|video|video-choice|video\/stop)$/u;

/** Where a role stands at one end of a room: whether it sees it, and the center and stage it would need to act on. */
interface IEnd {
    acts: boolean;
    center?: string;
    seen: boolean;
    stage: string;
}

/**
 * Whether a role acts on a station: on its center and on one stage it serves.
 *
 * @param {Viewing} acting - Acting, asked as Viewing is.
 * @param {string} station - The station's id.
 * @returns {boolean}
 */
const actsOnStation = (acting: Viewing, station: string) => acting.seesStation(station);

/**
 * Says whether a request of the screen needs more Acting than the role has.
 *
 * @param {Object} request - The request.
 * @param {string} request.method - Its method.
 * @param {string} request.route - Its route, without the screen's API prefix.
 * @param {IncomingMessage} request.req - The request, whose body may be asked for.
 * @param {ICoordinatorRole} request.role - The role.
 * @param {CoordinatorService} request.service - The coordinator service.
 * @param {Viewing} request.view - What the role sees.
 * @returns {Promise<IActingRefusal|undefined>} Nothing when the role may, or when the request is not one the role's Acting
 * decides, or is so malformed that the action refuses it itself.
 */
export async function actingRefusal({ method, req, role, route, service, view }: {
    method: string;
    req: IncomingMessage;
    role: ICoordinatorRole;
    route: string;
    service: CoordinatorService;
    view: Viewing;
}): Promise<IActingRefusal | undefined> {
    if (method !== 'POST') {
        return undefined;
    }

    const { layout } = service;

    // Acting asked the way Viewing is: the same question of another list of centers and stages.
    const acting = new Viewing({ viewing: role.acting }, layout);
    const notActing = (missing: INotActing): IActingRefusal => ({ error: 'not_acting', missing });

    // Declaring or cancelling a bypass day concerns every center.
    if (route === '/nhso/bypass' || route === '/nhso/bypass/cancel') {
        const lacking = layout.centers.find(c => !acting.seesCenter(c.id));

        return lacking ? notActing({ center: lacking.id }) : undefined;
    }

    const encounterRoute = ENCOUNTER_ACTIONS.exec(route) ?? /^\/encounters\/([^/]+)\/reopen$/u.exec(route);

    if (encounterRoute) {
        let id = encounterRoute[1];

        try {
            id = decodeURIComponent(id);
        } catch {
            return undefined;
        }

        const encounter = service.state.encounters.find(e => e.id === id);

        if (!encounter) {
            return undefined;
        }

        // Reopening is done again: it needs Acting on `done`, whatever stage the encounter is in.
        const stage = route.endsWith('/reopen') ? 'done' : encounter.stage;

        return acting.sees(acting.centerOf(encounter), stage)
            ? undefined
            : notActing({ center: acting.centerOf(encounter), stage });
    }

    if (route === '/encounters') {
        let body;

        try {
            body = await readJson(req) as { center?: unknown; clinic?: unknown; hn?: unknown; } | null;
        } catch {
            return undefined;
        }

        // Starting returns the patient's open encounter: one beyond Viewing is not to be revealed that way.
        const open = typeof body?.hn === 'string'
            ? service.state.encounters.find(e => e.hn === body.hn && e.stage !== DONE) : undefined;

        if (open && !view.covers(open)) {
            return { error: 'unknown_encounter' };
        }

        const resolved = resolvePathway(layout, {
            center: typeof body?.center === 'string' ? body.center : undefined,
            clinic: typeof body?.clinic === 'string' ? body.clinic : undefined
        });

        // An unknown center or clinic is the action's own refusal.
        if ('reason' in resolved) {
            return undefined;
        }

        return acting.sees(resolved.center, 'waiting') ? undefined : notActing({ center: resolved.center, stage: 'waiting' });
    }

    const joining = /^\/rooms\/([^/]+)\/join$/u.exec(route);
    let rooms: IRoom[] | undefined;
    let appointments: Awaited<ReturnType<typeof appointmentsOf>> = [];

    /**
     * Where the role stands at a patient's room, or nothing when there is none such to say anything of.
     *
     * @param {string} name - The room's name.
     * @returns {IEnd|undefined}
     */
    const patientsRoom = (name: string): IEnd | undefined => {
        const room = rooms?.find(r => r.kind === 'patient' && sameRoom(r.name, name));

        if (!room) {
            return undefined;
        }

        const encounter = room.encounterId ? service.state.encounters.find(e => e.id === room.encounterId) : undefined;

        if (encounter) {
            const center = acting.centerOf(encounter);

            return { acts: acting.sees(center, encounter.stage), center, seen: view.covers(encounter), stage: encounter.stage };
        }

        // No encounter yet: `waiting` in the appointment's center, or in any center for a patient with no appointment.
        const own = appointments.filter(a => sameRoom(a.hn, room.name));
        const centers = layout.centers.map(c => c.id);
        const clinicCenter = (clinic: string) => acting.centerOf({ clinic });

        return {
            acts: seesUnqueued(room, appointments, acting, clinicCenter, centers),
            center: own.length ? acting.centerOf({ clinic: own[0].clinic }) : undefined,
            seen: seesUnqueued(room, appointments, view, clinicCenter, centers),
            stage: 'waiting'
        };
    };

    /**
     * Where the role stands at a station's lounge.
     *
     * @param {string} name - The room's name.
     * @returns {IEnd|undefined}
     */
    const lounge = (name: string): IEnd | undefined => {
        const station = stationOfLounge(layout, name);

        if (!station) {
            return undefined;
        }

        return {
            acts: actsOnStation(acting, station.id),
            center: layout.centers.find(c => c.stations.some(s => s.id === station.id))?.id,
            seen: view.seesStation(station.id),
            stage: station.stages[0]
        };
    };

    /**
     * Refuses the first end of a request the role does not act on.
     *
     * @param {string[]} names - The rooms.
     * @returns {IActingRefusal|undefined}
     */
    const refuseEnds = (names: string[]): IActingRefusal | undefined => {
        for (const name of names) {
            const end = lounge(name) ?? patientsRoom(name);

            // A room that is not there, or no room, is the action's own refusal.
            if (!end) {
                continue;
            }
            if (!end.seen) {
                return { error: 'unknown_room' };
            }
            if (!end.acts) {
                return notActing({ center: end.center, stage: end.stage });
            }
        }

        return undefined;
    };

    if (joining) {
        let name;

        try {
            name = decodeURIComponent(joining[1]);
        } catch {
            return undefined;
        }
        rooms = await service.rooms();
        appointments = appointmentsOf(service, rooms);

        return refuseEnds([ name ]);
    }
    if (route === '/moves') {
        let body;

        try {
            body = await readJson(req) as { from?: { room?: unknown; }; to?: { room?: unknown; }; } | null;
        } catch {
            return undefined;
        }

        const names = [ body?.from?.room, body?.to?.room ].filter((r): r is string => typeof r === 'string' && Boolean(r));

        rooms = await service.rooms();
        appointments = appointmentsOf(service, rooms);

        return refuseEnds(names);
    }

    return undefined;
}

/**
 * Today's telemed appointments, which say the center of a patient in no queue.
 *
 * @param {CoordinatorService} service - The coordinator service.
 * @param {IRoom[]} rooms - The rooms now.
 * @returns {Object[]}
 */
function appointmentsOf(service: CoordinatorService, rooms: IRoom[]) {
    return service.telemedToday(rooms)?.appointments ?? [];
}
