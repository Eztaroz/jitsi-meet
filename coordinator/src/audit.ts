/**
 * The audit log's entries: who asked for each move and each stage change, and what came of it, who joined a patient's
 * room from the screen, and who exported the satisfaction surveys. They name no patient: a patient's room is referred
 * to by a keyed reference, so that the log can be searched for one room by someone who has the key, and tells nothing
 * to anyone who has not (ADR 0005).
 */
import { createHmac } from 'node:crypto';

import { backendSafeRoomName } from './roomName.ts';
import { type ILayout, stationsOf } from './rooms.ts';
import type { IMove, Stage } from './rules.ts';

/** What the audit log keeps of a coordinator account, before and after a change. */
export interface IAccountSnapshot {
    administrator: boolean;
    name?: string;

    /** The names of the roles it held, kept by the entries that give or take a role. */
    roles?: string[];
}

/** What the audit log keeps of a coordinator role, before and after a change. */
export interface IRoleSnapshot {
    acting: { centers: string[]; stages: string[]; };

    /** The staff ids of the accounts that held it. */
    holders: string[];
    name: string;
    viewing: { centers: string[]; stages: string[]; };
}

/** What the audit log keeps of a part of the layout, before and after a change: its name and what else it holds. */
export interface ILayoutPartSnapshot {
    data: unknown;
    name?: string;
}

/** The issuer of the changes the accounts command line makes. */
export const COMMAND_LINE = 'command-line';

export interface IAuditEntry {

    /**
     * For a video entry, what was asked: `play`, `stop` or `choose` (the video of a stage). For an NHSO bypass day,
     * `declare` or `cancel` (ADR 0020).
     */
    action?: 'add' | 'admin' | 'cancel' | 'change' | 'choose' | 'create' | 'declare' | 'delete' | 'grant' | 'play' | 'remove'
        | 'revoke' | 'seed' | 'stop' | 'switch' | 'unadmin' | 'update';

    /** For a change of an account, a role or a part of the layout, what it was afterwards; null when it no longer exists. */
    after?: IAccountSnapshot | ILayoutPartSnapshot | IRoleSnapshot | null;

    /** For a change of an account, a role or a part of the layout, what it was before; null when it did not exist. */
    before?: IAccountSnapshot | ILayoutPartSnapshot | IRoleSnapshot | null;
    at: Date;

    /** How many surveys, or encounters of bypass days, an export held. */
    count?: number;

    /** The day an NHSO bypass is for, as `YYYY-MM-DD`; for an export, its first day, with `lastDay` its last. */
    day?: string;

    /** A move's destination, or the room a coordinator joined: a lounge's name, or a keyed reference to a patient's room. */
    destination?: string;

    /** The doctor a doctor change set; absent when it took the doctor away. */
    doctor?: string;

    /** An encounter's id. */
    encounterId?: string;
    from?: Stage;

    /** `system` for the hospital's system, or a coordinator's verified identity id. */
    issuer: string;
    kind: 'account' | 'call_next' | 'consultation_unrecorded' | 'doctor' | 'join' | 'layout' | 'move' | 'nhso_bypass' | 'nhso_bypass_export'
        | 'questionnaire_sent' | 'reopen' | 'role' | 'role_change' | 'stage' | 'survey_export' | 'video';

    /** For an export of the NHSO bypass days, its last day, as `YYYY-MM-DD`. */
    lastDay?: string;
    outcome: string;

    /** The moved participant's verified identity id. */
    participantId?: string;

    /** The doctor a doctor change replaced. */
    previousDoctor?: string;

    /** The id of the questionnaire of the catalogue that was sent. */
    questionnaire?: string;
    reason?: string;

    /**
     * The id of the coordinator role the action was made in (ADR 0030); for choosing or switching a role, the role
     * chosen. Absent for the hospital's system, staff, and the command line.
     */
    role?: string;

    /** For switching a role, the id of the role it was switched from. */
    previousRole?: string;

    /** A move's origin: a lounge's name, or a keyed reference to a patient's room. */
    source?: string;

    /** For a video choice, the stage it is for. */
    stage?: string;

    /** For a change of an account, its staff id; for a role, its id; for a part of the layout, `<kind>:<id>` or `<kind>:<center>/<id>`. */
    target?: string;
    to?: Stage;

    /** For a video entry, the video's id in the catalogue. */
    video?: string;

    /** For a change of the layout, the version it was saved as. */
    version?: number;
}

/**
 * Refers to a room. A station's lounge is named as it is; any other room is a patient's, named by their HN, and is
 * referred to by a keyed reference.
 *
 * @param {string} key - The key of the references.
 * @param {string} room - The room.
 * @param {ILayout} layout - The stations, with their lounges.
 * @returns {string}
 */
export function auditRef(key: string, room: string, layout: Pick<ILayout, 'centers'>): string {
    const safe = backendSafeRoomName(room);

    if (stationsOf(layout).some(s => backendSafeRoomName(s.lounge) === safe)) {
        return room;
    }

    return `room:${createHmac('sha256', key).update(safe).digest('hex').slice(0, 16)}`;
}

/**
 * The entry of a move that has ended.
 *
 * @param {IMove} move - The move.
 * @param {Object} options - Options.
 * @param {Date} options.at - When it ended.
 * @param {string} options.issuer - Who asked.
 * @param {string} options.key - The key of the references.
 * @param {ILayout} options.layout - The stations, with their lounges.
 * @param {string} [options.role] - The coordinator role they asked in.
 * @returns {IAuditEntry}
 */
export function moveEntry(move: IMove, { at, issuer, key, layout, role }: {
    at: Date;
    issuer: string;
    key: string;
    layout: Pick<ILayout, 'centers'>;
    role?: string;
}): IAuditEntry {
    return {
        at,
        destination: auditRef(key, move.destination, layout),
        issuer,
        kind: 'move',
        outcome: move.state,
        participantId: move.identityId,
        reason: move.reason,
        ...role ? { role } : {},
        source: auditRef(key, move.origin, layout)
    };
}

/**
 * The entry of a coordinator joining a patient's room from the screen, as staff (ADR 0024).
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function joinEntry({ at, issuer, key, layout, outcome, reason, room }: {
    at: Date;
    issuer: string;
    key: string;
    layout: Pick<ILayout, 'centers'>;
    outcome: 'ok' | 'refused';
    reason?: string;
    room: string;
}): IAuditEntry {
    return { at, destination: auditRef(key, room, layout), issuer, kind: 'join', outcome, reason };
}

/**
 * The entry of a stage change.
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function stageEntry({ at, encounterId, from, issuer, outcome, reason, to }: {
    at: Date;
    encounterId: string;
    from?: Stage;
    issuer: string;
    outcome: 'ok' | 'refused';
    reason?: string;
    to: Stage;
}): IAuditEntry {
    return { at, encounterId, from, issuer, kind: 'stage', outcome, reason, to };
}

/**
 * The entry of a reopening, or of its refusal: who reopened which encounter, and the stage it went back to.
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function reopenEntry({ at, encounterId, issuer, outcome, reason, to }: {
    at: Date;
    encounterId: string;
    issuer: string;
    outcome: 'ok' | 'refused';
    reason?: string;
    to?: Stage;
}): IAuditEntry {
    return { at, encounterId, issuer, kind: 'reopen', outcome, reason, to };
}

/**
 * The entry of a change of an encounter's doctor.
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function doctorEntry({ at, doctor, encounterId, issuer, outcome, previousDoctor, reason }: {
    at: Date;
    doctor?: string;
    encounterId: string;
    issuer: string;
    outcome: 'ok' | 'refused';
    previousDoctor?: string;
    reason?: string;
}): IAuditEntry {
    return { at, doctor, encounterId, issuer, kind: 'doctor', outcome, previousDoctor, reason };
}

/**
 * The entry of a waiting video being played or stopped.
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function videoEntry({ action, at, encounterId, issuer, outcome, reason, stage, video }: {
    action: 'choose' | 'play' | 'stop';
    at: Date;
    encounterId: string;
    issuer: string;
    outcome: 'ok' | 'refused';
    reason?: string;
    stage?: string;
    video?: string;
}): IAuditEntry {
    return { action, at, encounterId, issuer, kind: 'video', outcome, reason, stage, video };
}

/**
 * The entry of a health questionnaire sent to a patient, or refused. It names the encounter, never the patient.
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function questionnaireEntry({ at, encounterId, issuer, outcome, questionnaire, reason }: {
    at: Date;
    encounterId: string;
    issuer: string;
    outcome: 'ok' | 'refused';
    questionnaire: string;
    reason?: string;
}): IAuditEntry {
    return { at, encounterId, issuer, kind: 'questionnaire_sent', outcome, questionnaire, reason };
}

/**
 * The entry of a staff member's call for the next patient. It names the encounter called, if there was one, not the
 * patient.
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function callNextEntry({ at, encounterId, issuer, outcome, reason }: {
    at: Date;
    encounterId?: string;
    issuer: string;
    outcome: 'ok' | 'refused';
    reason?: string;
}): IAuditEntry {
    return { at, encounterId, issuer, kind: 'call_next', outcome, reason };
}

/**
 * The entry of a consultation that is no longer recorded: its recorder bot was lost and no other had room to take it
 * over (ADR 0016). It names the encounter, never the patient.
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function unrecordedEntry({ at, encounterId, reason }: { at: Date; encounterId: string; reason: string; }): IAuditEntry {
    return { at, encounterId, issuer: 'system', kind: 'consultation_unrecorded', outcome: 'unrecorded', reason };
}

/**
 * The entry of a change of a coordinator account: added, removed, made an administrator or not. It names the account's
 * staff id, a staff member's and not a patient's.
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function accountEntry({ action, after, at, before, issuer, target }: {
    action: 'add' | 'admin' | 'grant' | 'remove' | 'revoke' | 'unadmin';
    after: IAccountSnapshot | null;
    at: Date;
    before: IAccountSnapshot | null;
    issuer: string;
    target: string;
}): IAuditEntry {
    return { action, after, at, before, issuer, kind: 'account', outcome: 'ok', target };
}

/**
 * The entry of a change an administrator made to a coordinator role: making it, editing it, or deleting it (ADR 0030).
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function roleChangeEntry({ action, after, at, before, issuer, target }: {
    action: 'create' | 'delete' | 'update';
    after: IRoleSnapshot | null;
    at: Date;
    before: IRoleSnapshot | null;
    issuer: string;
    target: string;
}): IAuditEntry {
    return { action, after, at, before, issuer, kind: 'role_change', outcome: 'ok', target };
}

/**
 * The entry of the layout being seeded from the rooms file, once, by the command line (ADR 0029). `count` is how many
 * parts the layout has, and `version` the version it was saved as.
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function layoutSeededEntry({ at, count, version }: { at: Date; count: number; version: number; }): IAuditEntry {
    return {
        action: 'seed', at, count, issuer: COMMAND_LINE, kind: 'layout', outcome: 'ok', reason: 'seeded from the rooms file',
        version
    };
}

/**
 * The entry of a coordinator choosing the role they work in, after signing in, or switching to another (ADR 0030). It
 * names the account and the role, never a patient.
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function roleEntry({ at, issuer, previousRole, role }: {
    at: Date;
    issuer: string;
    previousRole?: string;
    role: string;
}): IAuditEntry {
    return {
        action: previousRole === undefined ? 'choose' : 'switch',
        at,
        issuer,
        kind: 'role',
        outcome: 'ok',
        ...previousRole === undefined ? {} : { previousRole },
        role
    };
}

/**
 * The entry of one change an administrator saved in the layout: a part added, changed or removed, with what it was before
 * and after (ADR 0029).
 *
 * @param {Object} options - Options.
 * @returns {IAuditEntry}
 */
export function layoutChangeEntry({ action, after, at, before, issuer, target, version }: {
    action: 'add' | 'change' | 'remove';
    after: ILayoutPartSnapshot | null;
    at: Date;
    before: ILayoutPartSnapshot | null;
    issuer: string;
    target: string;
    version: number;
}): IAuditEntry {
    return { action, after, at, before, issuer, kind: 'layout', outcome: 'ok', target, version };
}
