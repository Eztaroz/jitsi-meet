/**
 * Persists the rules module's state in SQLite, one change at a time, so that encounters survive a restart.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { IAuditEntry } from './audit.ts';
import type { ITelemedAppointment } from './his.ts';
import { DatabaseError } from './mariadbClient.ts';
import type { IBypassDay } from './nhso.ts';
import { DEFAULT_PATHWAY_ID } from './pathways.ts';
import { type ICoordinatorRole, roleOfRow } from './roles.ts';
import { type ILayoutPart, type IStoredLayout, type LayoutPartKind, NO_LAYOUT } from './layoutStorage.ts';
import type { ISentQuestionnaire } from './questionnaires.ts';
import type { IEncounter, IMove, IState } from './rules.ts';
import type { StoreChange } from './stateChanges.ts';
import type { ISurvey } from './surveys.ts';

/** What the coordinator service keeps about a move beside the rules module's state, so that a restart can pick it up. */
export interface IMoveRecord {

    /** Whether the move's end is in the audit log. */
    audited: boolean;

    /** The absolute deadline of each pending timer. */
    deadlines: { move_arrival?: Date; };

    /** Who asked: `system`, or a coordinator's verified identity id. */
    issuer: string;

    /** The coordinator role a coordinator asked in (ADR 0030); absent for the system and for staff. */
    role?: string;
}

/** A consultation: one stretch of a patient's room that a recorder bot records as an evidence recording (ADR 0016). */
export interface IConsultation {

    /** The encounter the room was opened for. */
    encounterId: string;

    /**
     * When the coordinator service learned that the consultation ended: its recorder bot no longer runs it (nobody
     * joined, everyone left, or it was stopped). Unset while it has not ended. An ended consultation is never taken over.
     */
    endedAt?: Date;

    /** Made by the coordinator service, never by the recorder bot. It names the evidence recording. */
    id: string;

    /** The worker id of the recorder bot that records it. */
    recorderBot: string;

    /** Whether it is being recorded. */
    recording: boolean;
    startedAt: Date;
}

/**
 * A person who may sign in to the coordinator screen through AuthMedPSU (ADR 0022). AuthMedPSU says who someone is, not
 * that they are a coordinator: the list is kept by hand, with `node src/coordinatorAccountsMain.ts`.
 */
export interface ICoordinatorAccount {
    addedAt: Date;

    /** Whether it administers: manages accounts, roles and the layout on the admin page (ADR 0030). Set only when true. */
    administrator?: boolean;

    /** The name AuthMedPSU gave at the last sign-in, or the one given when the account was added. */
    name?: string;

    /** When they last signed in; unset when they never have. */
    signedInAt?: Date;

    /** The staff id: AuthMedPSU's `sub`. */
    staffId: string;
}

/** A row of the `coordinator_accounts` table, as either database returns it. */
export interface ICoordinatorAccountRow {
    added_at: string;
    administrator: number | null;
    name: string | null;
    signed_in_at: string | null;
    staff_id: string;
}

/**
 * Reads a coordinator account back from its row.
 *
 * @param {ICoordinatorAccountRow} r - The row.
 * @returns {ICoordinatorAccount}
 */
export function coordinatorAccountOfRow(r: ICoordinatorAccountRow): ICoordinatorAccount {
    return {
        addedAt: new Date(r.added_at),
        ...Number(r.administrator) ? { administrator: true } : {},
        ...r.name ? { name: r.name } : {},
        ...r.signed_in_at ? { signedInAt: new Date(r.signed_in_at) } : {},
        staffId: r.staff_id
    };
}

/**
 * The record of a move nothing has been kept about yet.
 *
 * @param {string} issuer - Who asked: `system`, or a coordinator's verified identity id.
 * @param {string} [role] - The coordinator role they asked in.
 * @returns {IMoveRecord}
 */
export function newMoveRecord(issuer = 'system', role?: string): IMoveRecord {
    return { audited: false, deadlines: {}, issuer, ...role ? { role } : {} };
}

/**
 * Reads the health questionnaires of an encounter back from their JSON, with their dates.
 *
 * @param {string} json - What was saved.
 * @returns {ISentQuestionnaire[]}
 */
function readQuestionnaires(json: string): ISentQuestionnaire[] {
    type Saved = Omit<ISentQuestionnaire, 'answeredAt' | 'closedAt' | 'sentAt'> & {
        answeredAt?: string; closedAt?: string; sentAt: string;
    };

    return (JSON.parse(json) as Saved[]).map(q => ({
        ...q,
        answeredAt: q.answeredAt ? new Date(q.answeredAt) : undefined,
        closedAt: q.closedAt ? new Date(q.closedAt) : undefined,
        sentAt: new Date(q.sentAt)
    }));
}

/** The copy of a day's telemed appointments, as the HIS was last read (ADR 0026). */
export interface ITelemedDay {

    /** In the order they were read: the earliest first, those without a time last. */
    appointments: ITelemedAppointment[];

    /** Whether the last read of the day failed. */
    failed: boolean;

    /** When the day was last read successfully; unset when it never was. */
    readAt?: Date;
}

/** A row of the `telemed_appointments` table, as either database returns it. */
export interface ITelemedAppointmentRow {
    clinic_code: string; doctor_code: number; hn: string; name: string; time: string | null;
}

/** A row of the `telemed_reads` table, as either database returns it. */
export interface ITelemedReadRow {
    failed: number; read_at: string | null;
}

/**
 * Puts a day's copy together from its rows.
 *
 * @param {ITelemedAppointmentRow[]} rows - The day's appointments, in order.
 * @param {ITelemedReadRow|undefined} read - What is kept about its reading.
 * @returns {ITelemedDay}
 */
export function telemedDayOfRows(rows: ITelemedAppointmentRow[], read?: ITelemedReadRow): ITelemedDay {
    return {
        appointments: rows.map(r => {
            return {
                clinicCode: r.clinic_code,
                doctorCode: Number(r.doctor_code),
                hn: r.hn,
                name: r.name,
                ...r.time ? { time: r.time } : {}
            };
        }),
        failed: Boolean(read?.failed),
        ...read?.read_at ? { readAt: new Date(read.read_at) } : {}
    };
}

/** What the coordinator service keeps its state in: SQLite (`Store`) or MariaDB (`MariaDbStore`). Every call is synchronous. */
export interface IStore {

    /**
     * Takes the place of the one active coordinator service, without waiting (ADR 0015).
     *
     * @returns {boolean} Whether this instance holds it now: true when it already did, false while another instance does.
     */
    acquireActive: () => boolean;

    /** Whether the access migration has run (ADR 0030): every account that existed then was given its role. */
    accessMigrated: () => boolean;

    /** Adds an entry to the audit log. */
    addAudit: (entry: IAuditEntry) => void;

    /**
     * Makes a coordinator role.
     *
     * @returns {boolean} Whether it was made: false when the id or the name is taken, which is left as it was.
     */
    addCoordinatorRole: (role: ICoordinatorRole) => boolean;

    /**
     * Lets a staff member sign in to the coordinator screen (ADR 0022).
     *
     * @returns {boolean} Whether it was added: false when the staff id already had an account, which is left as it was.
     */
    addCoordinatorAccount: (account: { addedAt: Date; name?: string; staffId: string; }) => boolean;

    /** Keeps a satisfaction survey. */
    addSurvey: (survey: ISurvey) => void;

    /** Reads every consultation, the oldest first. */
    allConsultations: () => IConsultation[];

    /**
     * Writes changes, in order, in one transaction: all of them are saved or none.
     *
     * @param {StoreChange[]} changes - What to write.
     * @returns {void}
     */
    apply: (changes: StoreChange[]) => void;

    /** Reads the newest audit entries, the newest first; with `kinds`, the newest of those kinds only. */
    audit: (limit: number, kinds?: IAuditEntry['kind'][]) => IAuditEntry[];

    /** Reads the NHSO bypass days from one day to another, both included, cancelled ones too, the earliest first. */
    bypassDays: (from: string, to: string) => IBypassDay[];

    /**
     * Checks that a write would be accepted, before anything that cannot be undone is done.
     *
     * @throws {DatabaseError} When the database cannot be reached or written, or the active place was lost.
     */
    checkWritable: () => void;

    /** Closes the database. */
    close: () => void;

    /** Reads the consultations with these ids, the oldest first; an id it does not know is left out. */
    consultationsByIds: (ids: string[]) => IConsultation[];

    /** Reads the consultations that are recording, or the ones that are not, the oldest first. */
    consultationsByRecording: (recording: boolean) => IConsultation[];

    /** Reads the consultations of an encounter, the oldest first. */
    consultationsOf: (encounterId: string) => IConsultation[];

    /**
     * Reads the consultations recording now: recording and not ended, of every recorder bot or of the one named, the
     * oldest first.
     */
    consultationsRecordingNow: (recorderBot?: string) => IConsultation[];

    /** Reads the coordinator account of a staff id; undefined when there is none. */
    coordinatorAccount: (staffId: string) => ICoordinatorAccount | undefined;

    /** Reads every coordinator account, by staff id. */
    coordinatorAccounts: () => ICoordinatorAccount[];

    /** Reads a coordinator role; undefined when there is none. */
    coordinatorRole: (id: string) => ICoordinatorRole | undefined;

    /** Reads every coordinator role, by name. */
    coordinatorRoles: () => ICoordinatorRole[];

    /**
     * Deletes the telemed appointments of every day before a day, with what is kept about their reading (ADR 0026).
     *
     * @returns {number} How many appointments.
     */
    deleteTelemedDaysBefore: (day: string) => number;

    /** Whether this instance holds the active place now. Throws when that cannot be told. */
    holdsActive: () => boolean;

    /**
     * Gives an account a role.
     *
     * @returns {boolean} Whether it holds it now: false when the account or the role does not exist.
     */
    grantRole: (staffId: string, roleId: string) => boolean;

    /** Reads the layout: its parts, removed ones included, and its version; version 0 and no parts when none was saved. */
    layout: () => IStoredLayout;

    /**
     * Runs the access migration (ADR 0030) in one transaction: makes the role, if there is one, gives it to every
     * account that exists, and notes that it was done.
     */
    migrateAccess: (role: ICoordinatorRole | undefined, at: Date) => void;

    /** Reads the saved state. */
    load: () => IState;

    /** Reads what the coordinator service kept about each saved move, by move id. */
    loadMoveRecords: () => Map<string, IMoveRecord>;

    /** Notes that a coordinator signed in, with the name AuthMedPSU gave, if it gave one. */
    noteCoordinatorSignIn: (staffId: string, name: string | undefined, at: Date) => void;

    /** Notes that the last read of a day's telemed appointments failed; the copy of the day stays. */
    noteTelemedReadFailed: (day: string) => void;

    /** Reads where each patient's own room is, by verified identity id. */
    patientRooms: () => Record<string, string>;

    /** Keeps an NHSO bypass day, or its cancelling: one per day (ADR 0020). */
    putBypassDay: (day: IBypassDay) => void;

    /**
     * Takes a role from an account, at once.
     *
     * @returns {boolean} Whether it held it.
     */
    revokeRole: (staffId: string, roleId: string) => boolean;

    /** Reads the role an account holds, as it is now; undefined when it does not hold it, or there is no such role. */
    roleHeldBy: (staffId: string, roleId: string) => ICoordinatorRole | undefined;

    /** Reads the roles an account holds, by name. */
    rolesOf: (staffId: string) => ICoordinatorRole[];

    /** Reads the staff ids of the accounts that hold a role, sorted. */
    roleHolders: (roleId: string) => string[];

    /**
     * Deletes a role and takes it from every account that holds it, at once.
     *
     * @returns {boolean} Whether there was such a role.
     */
    removeCoordinatorRole: (roleId: string) => boolean;

    /**
     * Changes a role's name, Viewing and Acting, keeping its id and its holders.
     *
     * @returns {boolean} Whether there was such a role.
     */
    updateCoordinatorRole: (role: ICoordinatorRole) => boolean;

    /**
     * Stops a staff member from signing in to the coordinator screen, at once: their session token is refused from
     * their next request.
     *
     * @returns {boolean} Whether there was such an account.
     */
    removeCoordinatorAccount: (staffId: string) => boolean;

    /**
     * Sets or clears the administrator flag of an account, at once: the admin page's next request is answered by it.
     *
     * @returns {boolean} Whether there was such an account.
     */
    setCoordinatorAdministrator: (staffId: string, administrator: boolean) => boolean;

    /** Replaces the copy of a day's telemed appointments with what was read, all of it or none (ADR 0026). */
    replaceTelemedDay: (day: string, appointments: ITelemedAppointment[], readAt: Date) => void;

    /**
     * Saves the whole layout, replacing what was kept, with the audit entries of the change, in one transaction: all of
     * it is saved or none (ADR 0029).
     *
     * @param {IStoredLayout} layout - The parts and the new version.
     * @param {IAuditEntry[]} [audit] - What to log with it.
     * @returns {void}
     */
    saveLayout: (layout: IStoredLayout, audit?: IAuditEntry[]) => void;

    /** Reads the station of each staff member, by verified identity id. */
    staffStations: () => Record<string, string>;

    /** Reads the satisfaction surveys submitted in a period, the oldest first. */
    surveys: (from: Date, to: Date) => ISurvey[];

    /** Deletes what is older than a time, and says how many of each. */
    sweep: (cutoff: Date) => ISweepResult;

    /** Reads the copy of a day's telemed appointments, empty when it was never read. */
    telemedDay: (day: string) => ITelemedDay;

    /** Marks the patients' own rooms as seen now. */
    touchPatientRooms: (seen: Record<string, string>) => void;

    /** Marks the staff's stations as seen now. */
    touchStaffStations: (seen: Record<string, string>) => void;
}

/** How many rows a retention sweep deleted, of each kind. */
export type ISweepResult = {
    audit: number;
    bypassDays: number;
    consultations: number;
    encounters: number;
    moves: number;
    patientRooms: number;
    staffStations: number;
    surveys: number;
};

/** A row of the `encounters` table, as either database returns it. */
export interface IEncounterRow {
    appointment_time: string | null;
    center: string | null; clinic: string | null; doctor: string | null; done_by: string | null; history: string | null;
    hn: string;
    id: string; pathway: string | null; questionnaires: string | null; stage: IEncounter['stage'];
    stage_started_at: string | null; started_at: string;
    unfinished: number | null; videos: string | null; visit_number: string | null;
}

/** A row of the `consultations` table, as either database returns it. */
export interface IConsultationRow {
    encounter_id: string; ended_at: string | null; id: string; recorder_bot: string; recording: number; started_at: string;
}

/**
 * Makes an encounter of a saved row.
 *
 * @param {IEncounterRow} r - The row.
 * @returns {IEncounter}
 */
export function encounterOfRow(r: IEncounterRow): IEncounter {
    const startedAt = new Date(r.started_at);
    const stageStartedAt = new Date(r.stage_started_at ?? r.started_at);
    const history = r.history
        ? (JSON.parse(r.history) as { at: string; stage: IEncounter['stage']; }[])
            .map(h => ({ at: new Date(h.at), stage: h.stage }))
        : [ { at: stageStartedAt, stage: r.stage } ];

    return {
        history,
        hn: r.hn,
        id: r.id,

        // An encounter stored before pathways followed the only one there was.
        pathway: r.pathway ?? DEFAULT_PATHWAY_ID,
        stage: r.stage,
        stageStartedAt,
        startedAt,
        ...r.appointment_time ? { appointmentTime: r.appointment_time } : {},
        ...r.center ? { center: r.center } : {},
        ...r.clinic ? { clinic: r.clinic } : {},
        ...r.doctor ? { doctor: r.doctor } : {},
        ...r.done_by ? { doneBy: r.done_by } : {},
        ...r.questionnaires ? { questionnaires: readQuestionnaires(r.questionnaires) } : {},
        ...r.unfinished ? { unfinished: true as const } : {},
        ...r.videos ? { videos: JSON.parse(r.videos) as Record<string, string> } : {},
        ...r.visit_number ? { visitNumber: r.visit_number } : {}
    };
}

/**
 * Makes a consultation of a saved row.
 *
 * @param {IConsultationRow} r - The row.
 * @returns {IConsultation}
 */
export function consultationOfRow(r: IConsultationRow): IConsultation {
    return {
        encounterId: r.encounter_id,
        id: r.id,
        recorderBot: r.recorder_bot,
        recording: Boolean(r.recording),
        startedAt: new Date(r.started_at),
        ...r.ended_at ? { endedAt: new Date(r.ended_at) } : {}
    };
}

/**
 * Reads a saved move and its record back, with their dates.
 *
 * @param {string} moveJson - The saved move.
 * @param {string} recordJson - The saved record.
 * @returns {Object}
 */
export function moveOfRow(moveJson: string, recordJson: string): { move: IMove; record: IMoveRecord; } {
    const move = JSON.parse(moveJson) as IMove & { startedAt: string; };

    // A record from when patients were moved may also hold a consultation id and a preparation deadline.
    const record = JSON.parse(recordJson) as Omit<IMoveRecord, 'deadlines'> & {
        deadlines: Record<string, string>;
    };

    return {
        move: { ...move, startedAt: new Date(move.startedAt) },
        record: {
            audited: record.audited,
            deadlines: record.deadlines.move_arrival ? { move_arrival: new Date(record.deadlines.move_arrival) } : {},
            issuer: record.issuer,
            ...record.role ? { role: record.role } : {}
        }
    };
}

/**
 * The `WHERE` of a read of the audit log by kind. An entry is kept as JSON, so the kind is matched in the text, which
 * both stores understand; the caller keeps only entries whose kind is exactly one asked for.
 *
 * @param {string[]} [kinds] - The kinds; every kind when not given.
 * @returns {Object} The clause, empty for every kind, and its parameters.
 */
export function auditKindFilter(kinds?: string[]): { params: string[]; where: string; } {
    if (!kinds) {
        return { params: [], where: '' };
    }

    return {
        params: kinds.map(kind => `%"kind":"${kind}"%`),
        where: kinds.length ? `WHERE ${kinds.map(() => 'entry LIKE ?').join(' OR ')}` : 'WHERE 1 = 0'
    };
}

/**
 * Reads a saved audit entry back, with its date.
 *
 * @param {string} json - What was saved.
 * @returns {IAuditEntry}
 */
export function auditOfRow(json: string): IAuditEntry {
    const entry = JSON.parse(json) as IAuditEntry;

    return { ...entry, at: new Date(entry.at) };
}

/**
 * Reads a saved NHSO bypass day back, with its times.
 *
 * @param {string} json - What was saved.
 * @returns {IBypassDay}
 */
export function bypassDayOfRow(json: string): IBypassDay {
    const day = JSON.parse(json) as IBypassDay & { cancelledAt?: string; declaredAt: string; };

    return {
        ...day,
        declaredAt: new Date(day.declaredAt),
        ...day.cancelledAt ? { cancelledAt: new Date(day.cancelledAt) } : {}
    };
}

/**
 * Reads a saved survey back, with its date.
 *
 * @param {string} json - What was saved.
 * @returns {ISurvey}
 */
export function surveyOfRow(json: string): ISurvey {
    const survey = JSON.parse(json) as ISurvey & { submittedAt: string; };

    return { ...survey, submittedAt: new Date(survey.submittedAt) };
}

/** A row of the `coordinator_roles` table, as either database returns it. */
export interface IRoleRow {
    acting: string;
    id: string;
    name: string;
    viewing: string;
}

/** A row of the `layout_parts` table, as either database returns it. */
export interface ILayoutPartRow {
    data: string;
    id: string;
    kind: string;
    name: string | null;
    position: number | bigint;
    removed_at: string | null;
    removed_by: string | null;
    scope: string;
}

/**
 * Reads a part of the layout back.
 *
 * @param {ILayoutPartRow} r - The row.
 * @returns {ILayoutPart}
 */
export function layoutPartOfRow(r: ILayoutPartRow): ILayoutPart {
    return {
        data: r.data,
        id: r.id,
        kind: r.kind as LayoutPartKind,
        ...r.name === null ? {} : { name: r.name },
        position: Number(r.position),
        ...r.removed_at === null ? {} : { removed: { at: new Date(r.removed_at), by: r.removed_by ?? '' } },
        scope: r.scope
    };
}

/**
 * Makes the values of a part's row, in the order of the columns of `layout_parts`.
 *
 * @param {ILayoutPart} part - The part.
 * @returns {unknown[]}
 */
export function layoutPartValues(part: ILayoutPart): unknown[] {
    return [ part.kind, part.scope, part.id, part.position, part.name ?? null, part.data,
        part.removed?.at.toISOString() ?? null, part.removed?.by ?? null ];
}

export const LAYOUT_PART_COLUMNS = 'kind, scope, id, position, name, data, removed_at, removed_by';

export class Store implements IStore {
    private readonly _db: DatabaseSync;

    /**
     * Opens, and if need be creates, the database in a directory.
     *
     * @param {string} dir - The directory.
     */
    constructor(dir: string) {
        mkdirSync(dir, { recursive: true });
        this._db = new DatabaseSync(join(dir, 'coordinator.sqlite'));

        // Overwrites what is deleted, so that a patient's name does not stay in the file's free pages (ADR 0026).
        this._db.exec('PRAGMA secure_delete = ON');
        this._db.exec(`CREATE TABLE IF NOT EXISTS encounters (
            id TEXT PRIMARY KEY,
            hn TEXT NOT NULL,
            stage TEXT NOT NULL,
            started_at TEXT NOT NULL
        )`);

        this._db.exec(`CREATE TABLE IF NOT EXISTS audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at TEXT NOT NULL,
            entry TEXT NOT NULL
        )`);

        this._db.exec(`CREATE TABLE IF NOT EXISTS moves (
            id TEXT PRIMARY KEY,
            started_at TEXT NOT NULL,
            move TEXT NOT NULL,
            record TEXT NOT NULL
        )`);

        this._db.exec(`CREATE TABLE IF NOT EXISTS patient_rooms (
            identity_id TEXT PRIMARY KEY,
            room TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )`);

        this._db.exec(`CREATE TABLE IF NOT EXISTS staff_stations (
            identity_id TEXT PRIMARY KEY,
            station TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )`);

        this._db.exec(`CREATE TABLE IF NOT EXISTS surveys (
            id TEXT PRIMARY KEY,
            submitted_at TEXT NOT NULL,
            survey TEXT NOT NULL
        )`);
        this._db.exec('CREATE INDEX IF NOT EXISTS surveys_submitted_at ON surveys (submitted_at)');

        this._db.exec(`CREATE TABLE IF NOT EXISTS nhso_bypass_days (
            day TEXT PRIMARY KEY,
            declared_at TEXT NOT NULL,
            record TEXT NOT NULL
        )`);

        // The day's telemed appointments, with patients' names: only today's are kept (ADR 0026).
        this._db.exec(`CREATE TABLE IF NOT EXISTS telemed_appointments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            day TEXT NOT NULL,
            hn TEXT NOT NULL,
            name TEXT NOT NULL,
            time TEXT,
            clinic_code TEXT NOT NULL,
            doctor_code INTEGER NOT NULL
        )`);
        this._db.exec('CREATE INDEX IF NOT EXISTS telemed_appointments_day ON telemed_appointments (day)');
        this._db.exec(`CREATE TABLE IF NOT EXISTS telemed_reads (
            day TEXT PRIMARY KEY,
            read_at TEXT,
            failed INTEGER NOT NULL
        )`);

        // Never swept: an account lasts until it is removed (ADR 0022).
        this._db.exec(`CREATE TABLE IF NOT EXISTS coordinator_accounts (
            staff_id TEXT PRIMARY KEY,
            name TEXT,
            added_at TEXT NOT NULL,
            signed_in_at TEXT
        )`);

        // A database made before administrators gets the column added.
        if (!(this._db.prepare('PRAGMA table_info(coordinator_accounts)').all() as { name: string; }[])
            .some(c => c.name === 'administrator')) {
            this._db.exec('ALTER TABLE coordinator_accounts ADD COLUMN administrator INTEGER NOT NULL DEFAULT 0');
        }

        // Coordinator roles, who holds them, and whether the access migration ran (ADR 0030).
        this._db.exec(`CREATE TABLE IF NOT EXISTS coordinator_roles (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            viewing TEXT NOT NULL,
            acting TEXT NOT NULL
        )`);
        this._db.exec(`CREATE TABLE IF NOT EXISTS coordinator_role_holders (
            staff_id TEXT NOT NULL,
            role_id TEXT NOT NULL,
            PRIMARY KEY (staff_id, role_id)
        )`);
        this._db.exec('CREATE TABLE IF NOT EXISTS coordinator_access (id INTEGER PRIMARY KEY CHECK (id = 1), migrated_at TEXT NOT NULL)');

        // The layout (ADR 0029): a row for each part, removed ones kept; one row for the version.
        this._db.exec(`CREATE TABLE IF NOT EXISTS layout_parts (
            kind TEXT NOT NULL,
            scope TEXT NOT NULL,
            id TEXT NOT NULL,
            position INTEGER NOT NULL,
            name TEXT,
            data TEXT NOT NULL,
            removed_at TEXT,
            removed_by TEXT,
            PRIMARY KEY (kind, scope, id)
        )`);
        this._db.exec('CREATE TABLE IF NOT EXISTS layout_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)');

        this._db.exec(`CREATE TABLE IF NOT EXISTS consultations (
            id TEXT PRIMARY KEY,
            encounter_id TEXT NOT NULL,
            recorder_bot TEXT NOT NULL,
            recording INTEGER NOT NULL,
            started_at TEXT NOT NULL
        )`);
        this._db.exec('CREATE INDEX IF NOT EXISTS consultations_encounter ON consultations (encounter_id)');

        // A database made before consultations could end gets the column added.
        const consultationColumns = (this._db.prepare('PRAGMA table_info(consultations)').all() as { name: string; }[])
            .map(c => c.name);

        if (!consultationColumns.includes('ended_at')) {
            this._db.exec('ALTER TABLE consultations ADD COLUMN ended_at TEXT');
        }

        // A database made before stages or pathways gets the columns added.
        const columns = (this._db.prepare('PRAGMA table_info(encounters)').all() as { name: string; }[]).map(c => c.name);

        for (const [ name, type ] of [ [ 'stage_started_at', 'TEXT' ], [ 'history', 'TEXT' ], [ 'unfinished', 'INTEGER' ], [ 'pathway', 'TEXT' ],
            [ 'visit_number', 'TEXT' ], [ 'center', 'TEXT' ], [ 'clinic', 'TEXT' ], [ 'doctor', 'TEXT' ],
            [ 'questionnaires', 'TEXT' ], [ 'videos', 'TEXT' ], [ 'appointment_time', 'TEXT' ], [ 'done_by', 'TEXT' ] ]) {
            if (!columns.includes(name)) {
                this._db.exec(`ALTER TABLE encounters ADD COLUMN ${name} ${type}`);
            }
        }
    }

    /**
     * Reads the saved state.
     *
     * @returns {IState}
     */
    load(): IState {
        const rows = this._db.prepare('SELECT * FROM encounters ORDER BY started_at').all() as unknown as IEncounterRow[];

        return {
            encounters: rows.map(encounterOfRow),
            moves: this._loadMoves().map(({ move }) => move),
            patientRooms: this.patientRooms(),
            staffStations: this.staffStations()
        };
    }

    /**
     * Reads what the coordinator service kept about each saved move.
     *
     * @returns {Map<string, IMoveRecord>} By move id.
     */
    loadMoveRecords(): Map<string, IMoveRecord> {
        return new Map(this._loadMoves().map(({ move, record }) => [ move.id, record ]));
    }

    /**
     * Reads the consultations of an encounter, and so which evidence recordings belong to it.
     *
     * @param {string} encounterId - The encounter.
     * @returns {IConsultation[]} The oldest first.
     */
    consultationsOf(encounterId: string): IConsultation[] {
        const rows = this._db.prepare('SELECT * FROM consultations WHERE encounter_id = ? ORDER BY started_at, id')
            .all(encounterId) as unknown as IConsultationRow[];

        return rows.map(consultationOfRow);
    }

    /**
     * Reads the consultations with these ids.
     *
     * @param {string[]} ids - The ids.
     * @returns {IConsultation[]} The oldest first; an id it does not know is left out.
     */
    consultationsByIds(ids: string[]): IConsultation[] {
        if (!ids.length) {
            return [];
        }

        const rows = this._db.prepare(`SELECT * FROM consultations WHERE id IN (${ids.map(() => '?').join(', ')}) ORDER BY started_at, id`)
            .all(...ids) as unknown as IConsultationRow[];

        return rows.map(consultationOfRow);
    }

    /**
     * Reads the consultations that are recording, or the ones that are not.
     *
     * @param {boolean} recording - Which.
     * @returns {IConsultation[]} The oldest first.
     */
    consultationsByRecording(recording: boolean): IConsultation[] {
        const rows = this._db.prepare('SELECT * FROM consultations WHERE recording = ? ORDER BY started_at, id')
            .all(recording ? 1 : 0) as unknown as IConsultationRow[];

        return rows.map(consultationOfRow);
    }

    /**
     * Reads the consultations recording now: recording and not ended.
     *
     * @param {string} [recorderBot] - Only those of this recorder bot; unset, those of every recorder bot.
     * @returns {IConsultation[]} The oldest first.
     */
    consultationsRecordingNow(recorderBot?: string): IConsultation[] {
        const rows = (recorderBot === undefined
            ? this._db.prepare('SELECT * FROM consultations WHERE recording = 1 AND ended_at IS NULL ORDER BY started_at, id').all()
            : this._db.prepare(`SELECT * FROM consultations WHERE recording = 1 AND ended_at IS NULL AND recorder_bot = ?
                ORDER BY started_at, id`).all(recorderBot)) as unknown as IConsultationRow[];

        return rows.map(consultationOfRow);
    }

    /**
     * Reads every consultation.
     *
     * @returns {IConsultation[]} The oldest first.
     */
    allConsultations(): IConsultation[] {
        const rows = this._db.prepare('SELECT * FROM consultations ORDER BY started_at, id').all() as unknown as IConsultationRow[];

        return rows.map(consultationOfRow);
    }

    /**
     * Reads where each patient's own room is, by verified identity id.
     *
     * @returns {Record<string, string>}
     */
    patientRooms(): Record<string, string> {
        const rows = this._db.prepare('SELECT identity_id, room FROM patient_rooms').all() as {
            identity_id: string; room: string;
        }[];

        return Object.fromEntries(rows.map(r => [ r.identity_id, r.room ]));
    }

    /**
     * Reads the station of each staff member, by verified identity id.
     *
     * @returns {Record<string, string>}
     */
    staffStations(): Record<string, string> {
        const rows = this._db.prepare('SELECT identity_id, station FROM staff_stations').all() as {
            identity_id: string; station: string;
        }[];

        return Object.fromEntries(rows.map(r => [ r.identity_id, r.station ]));
    }

    /**
     * Reads the saved moves with their records.
     *
     * @returns {Object[]}
     */
    private _loadMoves(): { move: IMove; record: IMoveRecord; }[] {
        const rows = this._db.prepare('SELECT move, record FROM moves ORDER BY started_at').all() as {
            move: string; record: string;
        }[];

        return rows.map(r => moveOfRow(r.move, r.record));
    }

    /**
     * Writes changes, in order, in one transaction: all of them are saved or none.
     *
     * @param {StoreChange[]} changes - What to write.
     * @returns {void}
     */
    apply(changes: StoreChange[]): void {
        if (!changes.length) {
            return;
        }
        this._db.exec('BEGIN');
        try {
            for (const change of changes) {
                this._write(change);
            }
            this._db.exec('COMMIT');
        } catch (error) {
            this._db.exec('ROLLBACK');
            throw error;
        }
    }

    /**
     * Writes one change.
     *
     * @param {StoreChange} change - The change.
     * @returns {void}
     */
    private _write(change: StoreChange): void {
        const now = new Date().toISOString();

        switch (change.kind) {
        case 'audit':
            this.addAudit(change.audit);
            break;
        case 'consultation': {
            const c = change.consultation;

            this._db.prepare(`INSERT OR REPLACE INTO consultations (id, encounter_id, recorder_bot, recording, started_at, ended_at)
                VALUES (?, ?, ?, ?, ?, ?)`)
                .run(c.id, c.encounterId, c.recorderBot, c.recording ? 1 : 0, c.startedAt.toISOString(), c.endedAt?.toISOString() ?? null);
            break;
        }
        case 'encounter': {
            const e = change.encounter;

            this._db.prepare(`INSERT OR REPLACE INTO encounters
                (id, hn, stage, started_at, stage_started_at, history, unfinished, pathway, visit_number, center, clinic,
                    doctor, questionnaires, videos, appointment_time, done_by)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(e.id, e.hn, e.stage, e.startedAt.toISOString(), e.stageStartedAt.toISOString(),
                    JSON.stringify(e.history), e.unfinished ? 1 : 0, e.pathway, e.visitNumber ?? null, e.center ?? null,
                    e.clinic ?? null, e.doctor ?? null, e.questionnaires?.length ? JSON.stringify(e.questionnaires) : null,
                    e.videos && Object.keys(e.videos).length ? JSON.stringify(e.videos) : null, e.appointmentTime ?? null,
                    e.doneBy ?? null);
            break;
        }
        case 'move':
            this._db.prepare('INSERT OR REPLACE INTO moves (id, started_at, move, record) VALUES (?, ?, ?, ?)')
                .run(change.move.id, change.move.startedAt.toISOString(), JSON.stringify(change.move),
                    JSON.stringify(change.record));
            break;
        case 'patient_room':
            if (change.room === undefined) {
                this._db.prepare('DELETE FROM patient_rooms WHERE identity_id = ?').run(change.identityId);
            } else {
                this._db.prepare('INSERT OR REPLACE INTO patient_rooms (identity_id, room, updated_at) VALUES (?, ?, ?)')
                    .run(change.identityId, change.room, now);
            }
            break;
        case 'staff_station':
            if (change.station === undefined) {
                this._db.prepare('DELETE FROM staff_stations WHERE identity_id = ?').run(change.identityId);
            } else {
                this._db.prepare('INSERT OR REPLACE INTO staff_stations (identity_id, station, updated_at) VALUES (?, ?, ?)')
                    .run(change.identityId, change.station, now);
            }
            break;
        }
    }

    /**
     * Adds an entry to the audit log.
     *
     * @param {IAuditEntry} entry - The entry.
     * @returns {void}
     */
    addAudit(entry: IAuditEntry): void {
        this._db.prepare('INSERT INTO audit (at, entry) VALUES (?, ?)').run(entry.at.toISOString(), JSON.stringify(entry));
    }

    /**
     * Reads the newest audit entries.
     *
     * @param {number} limit - How many.
     * @param {IAuditEntry['kind'][]} [kinds] - Only entries of these kinds, chosen before the limit.
     * @returns {IAuditEntry[]} The newest first.
     */
    audit(limit: number, kinds?: IAuditEntry['kind'][]): IAuditEntry[] {
        const { params, where } = auditKindFilter(kinds);
        const rows = this._db.prepare(`SELECT entry FROM audit ${where} ORDER BY at DESC, id DESC LIMIT ?`)
            .all(...params, limit) as { entry: string; }[];

        return rows.map(r => auditOfRow(r.entry)).filter(e => !kinds || kinds.includes(e.kind));
    }

    /**
     * Keeps a satisfaction survey.
     *
     * @param {ISurvey} survey - The survey.
     * @returns {void}
     */
    addSurvey(survey: ISurvey): void {
        this._db.prepare('INSERT INTO surveys (id, submitted_at, survey) VALUES (?, ?, ?)')
            .run(survey.id, survey.submittedAt.toISOString(), JSON.stringify(survey));
    }

    /**
     * Keeps an NHSO bypass day, or its cancelling.
     *
     * @param {IBypassDay} day - The day.
     * @returns {void}
     */
    putBypassDay(day: IBypassDay): void {
        this._db.prepare('INSERT INTO nhso_bypass_days (day, declared_at, record) VALUES (?, ?, ?) '
            + 'ON CONFLICT (day) DO UPDATE SET declared_at = excluded.declared_at, record = excluded.record')
            .run(day.day, day.declaredAt.toISOString(), JSON.stringify(day));
    }

    /**
     * Lets a staff member sign in to the coordinator screen.
     *
     * @param {Object} account - The staff id, when, and a name if one is known.
     * @returns {boolean} Whether it was added.
     */
    addCoordinatorAccount(account: { addedAt: Date; name?: string; staffId: string; }): boolean {
        const result = this._db.prepare('INSERT INTO coordinator_accounts (staff_id, name, added_at) VALUES (?, ?, ?) '
            + 'ON CONFLICT (staff_id) DO NOTHING')
            .run(account.staffId, account.name ?? null, account.addedAt.toISOString());

        return Number(result.changes) > 0;
    }

    /**
     * Reads the coordinator account of a staff id.
     *
     * @param {string} staffId - The staff id.
     * @returns {ICoordinatorAccount|undefined}
     */
    coordinatorAccount(staffId: string): ICoordinatorAccount | undefined {
        const row = this._db.prepare('SELECT * FROM coordinator_accounts WHERE staff_id = ?').get(staffId) as
            ICoordinatorAccountRow | undefined;

        return row && coordinatorAccountOfRow(row);
    }

    /**
     * Reads every coordinator account.
     *
     * @returns {ICoordinatorAccount[]} By staff id.
     */
    coordinatorAccounts(): ICoordinatorAccount[] {
        return (this._db.prepare('SELECT * FROM coordinator_accounts ORDER BY staff_id').all() as unknown as
            ICoordinatorAccountRow[]).map(coordinatorAccountOfRow);
    }

    /**
     * Notes that a coordinator signed in.
     *
     * @param {string} staffId - The staff id.
     * @param {string|undefined} name - The name AuthMedPSU gave; the one kept stays when it gave none.
     * @param {Date} at - When.
     * @returns {void}
     */
    noteCoordinatorSignIn(staffId: string, name: string | undefined, at: Date): void {
        this._db.prepare('UPDATE coordinator_accounts SET name = COALESCE(?, name), signed_in_at = ? WHERE staff_id = ?')
            .run(name ?? null, at.toISOString(), staffId);
    }

    /**
     * Stops a staff member from signing in to the coordinator screen.
     *
     * @param {string} staffId - The staff id.
     * @returns {boolean} Whether there was such an account.
     */
    removeCoordinatorAccount(staffId: string): boolean {
        this._db.prepare('DELETE FROM coordinator_role_holders WHERE staff_id = ?').run(staffId);

        return Number(this._db.prepare('DELETE FROM coordinator_accounts WHERE staff_id = ?').run(staffId).changes) > 0;
    }

    /**
     * Whether the access migration has run.
     *
     * @returns {boolean}
     */
    accessMigrated(): boolean {
        return Boolean(this._db.prepare('SELECT 1 AS done FROM coordinator_access WHERE id = 1').get());
    }

    /**
     * Makes a coordinator role.
     *
     * @param {ICoordinatorRole} role - The role.
     * @returns {boolean} Whether it was made.
     */
    addCoordinatorRole(role: ICoordinatorRole): boolean {
        return Number(this._db.prepare('INSERT OR IGNORE INTO coordinator_roles (id, name, viewing, acting) VALUES (?, ?, ?, ?)')
            .run(role.id, role.name, JSON.stringify(role.viewing), JSON.stringify(role.acting)).changes) > 0;
    }

    /**
     * Reads a coordinator role.
     *
     * @param {string} id - Its id.
     * @returns {ICoordinatorRole|undefined}
     */
    coordinatorRole(id: string): ICoordinatorRole | undefined {
        const row = this._db.prepare('SELECT * FROM coordinator_roles WHERE id = ?').get(id) as unknown as IRoleRow | undefined;

        return row && roleOfRow(row);
    }

    /**
     * Reads every coordinator role.
     *
     * @returns {ICoordinatorRole[]} By name.
     */
    coordinatorRoles(): ICoordinatorRole[] {
        return (this._db.prepare('SELECT * FROM coordinator_roles ORDER BY name').all() as unknown as IRoleRow[]).map(roleOfRow);
    }

    /**
     * Gives an account a role.
     *
     * @param {string} staffId - The staff id.
     * @param {string} roleId - The role's id.
     * @returns {boolean} Whether the account holds it now.
     */
    grantRole(staffId: string, roleId: string): boolean {
        if (!this.coordinatorAccount(staffId) || !this.coordinatorRole(roleId)) {
            return false;
        }
        this._db.prepare('INSERT OR IGNORE INTO coordinator_role_holders (staff_id, role_id) VALUES (?, ?)').run(staffId, roleId);

        return true;
    }

    /**
     * Runs the access migration.
     *
     * @param {ICoordinatorRole|undefined} role - The role every account is given.
     * @param {Date} at - When.
     * @returns {void}
     */
    migrateAccess(role: ICoordinatorRole | undefined, at: Date): void {
        this._db.exec('BEGIN');
        try {
            if (role) {
                this.addCoordinatorRole(role);
                this._db.prepare('INSERT OR IGNORE INTO coordinator_role_holders (staff_id, role_id) '
                    + 'SELECT staff_id, ? FROM coordinator_accounts').run(role.id);
            }
            this._db.prepare('INSERT OR REPLACE INTO coordinator_access (id, migrated_at) VALUES (1, ?)').run(at.toISOString());
            this._db.exec('COMMIT');
        } catch (error) {
            this._db.exec('ROLLBACK');
            throw error;
        }
    }

    /**
     * Takes a role from an account.
     *
     * @param {string} staffId - The staff id.
     * @param {string} roleId - The role's id.
     * @returns {boolean} Whether it held it.
     */
    revokeRole(staffId: string, roleId: string): boolean {
        return Number(this._db.prepare('DELETE FROM coordinator_role_holders WHERE staff_id = ? AND role_id = ?')
            .run(staffId, roleId).changes) > 0;
    }

    /**
     * Reads the role an account holds.
     *
     * @param {string} staffId - The staff id.
     * @param {string} roleId - The role's id.
     * @returns {ICoordinatorRole|undefined}
     */
    roleHeldBy(staffId: string, roleId: string): ICoordinatorRole | undefined {
        const row = this._db.prepare('SELECT r.* FROM coordinator_roles r JOIN coordinator_role_holders h ON h.role_id = r.id '
            + 'WHERE h.staff_id = ? AND r.id = ?').get(staffId, roleId) as unknown as IRoleRow | undefined;

        return row && roleOfRow(row);
    }

    /**
     * Reads the staff ids of the accounts that hold a role.
     *
     * @param {string} roleId - The role's id.
     * @returns {string[]} Sorted.
     */
    roleHolders(roleId: string): string[] {
        return (this._db.prepare('SELECT staff_id FROM coordinator_role_holders WHERE role_id = ? ORDER BY staff_id')
            .all(roleId) as { staff_id: string; }[]).map(r => r.staff_id);
    }

    /**
     * Deletes a role and takes it from every account that holds it.
     *
     * @param {string} roleId - The role's id.
     * @returns {boolean} Whether there was such a role.
     */
    removeCoordinatorRole(roleId: string): boolean {
        this._db.prepare('DELETE FROM coordinator_role_holders WHERE role_id = ?').run(roleId);

        return Number(this._db.prepare('DELETE FROM coordinator_roles WHERE id = ?').run(roleId).changes) > 0;
    }

    /**
     * Changes a role's name, Viewing and Acting.
     *
     * @param {ICoordinatorRole} role - The role, by its id.
     * @returns {boolean} Whether there was such a role.
     */
    updateCoordinatorRole(role: ICoordinatorRole): boolean {
        return Number(this._db.prepare('UPDATE coordinator_roles SET name = ?, viewing = ?, acting = ? WHERE id = ?')
            .run(role.name, JSON.stringify(role.viewing), JSON.stringify(role.acting), role.id).changes) > 0;
    }

    /**
     * Reads the roles an account holds.
     *
     * @param {string} staffId - The staff id.
     * @returns {ICoordinatorRole[]} By name.
     */
    rolesOf(staffId: string): ICoordinatorRole[] {
        return (this._db.prepare('SELECT r.* FROM coordinator_roles r JOIN coordinator_role_holders h ON h.role_id = r.id '
            + 'WHERE h.staff_id = ? ORDER BY r.name').all(staffId) as unknown as IRoleRow[]).map(roleOfRow);
    }

    /**
     * Reads the layout.
     *
     * @returns {IStoredLayout}
     */
    layout(): IStoredLayout {
        const row = this._db.prepare('SELECT version FROM layout_version WHERE id = 1').get() as { version: number | bigint; } | undefined;

        if (!row) {
            return NO_LAYOUT;
        }

        const rows = this._db.prepare(`SELECT ${LAYOUT_PART_COLUMNS} FROM layout_parts ORDER BY kind, scope, position, id`)
            .all() as unknown as ILayoutPartRow[];

        return { parts: rows.map(layoutPartOfRow), version: Number(row.version) };
    }

    /**
     * Saves the whole layout and the audit entries of the change.
     *
     * @param {IStoredLayout} layout - The parts and the version.
     * @param {IAuditEntry[]} audit - What to log with it.
     * @returns {void}
     */
    saveLayout(layout: IStoredLayout, audit: IAuditEntry[] = []): void {
        const insert = this._db.prepare(`INSERT INTO layout_parts (${LAYOUT_PART_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

        this._db.exec('BEGIN');
        try {
            this._db.exec('DELETE FROM layout_parts');
            for (const part of layout.parts) {
                insert.run(...layoutPartValues(part) as (string | number | null)[]);
            }
            this._db.prepare('INSERT OR REPLACE INTO layout_version (id, version) VALUES (1, ?)').run(layout.version);
            for (const entry of audit) {
                this.addAudit(entry);
            }
            this._db.exec('COMMIT');
        } catch (error) {
            this._db.exec('ROLLBACK');
            throw error;
        }
    }

    /**
     * Sets or clears the administrator flag of an account.
     *
     * @param {string} staffId - The staff id.
     * @param {boolean} administrator - The flag.
     * @returns {boolean} Whether there was such an account.
     */
    setCoordinatorAdministrator(staffId: string, administrator: boolean): boolean {
        return Number(this._db.prepare('UPDATE coordinator_accounts SET administrator = ? WHERE staff_id = ?')
            .run(administrator ? 1 : 0, staffId).changes) > 0;
    }

    /**
     * Reads the NHSO bypass days from one day to another.
     *
     * @param {string} from - The first day, as `YYYY-MM-DD`, included.
     * @param {string} to - The last day, included.
     * @returns {IBypassDay[]} The earliest first.
     */
    bypassDays(from: string, to: string): IBypassDay[] {
        const rows = this._db.prepare('SELECT record FROM nhso_bypass_days WHERE day >= ? AND day <= ? ORDER BY day')
            .all(from, to) as { record: string; }[];

        return rows.map(r => bypassDayOfRow(r.record));
    }

    /**
     * Reads the satisfaction surveys submitted in a period.
     *
     * @param {Date} from - The start of the period, included.
     * @param {Date} to - The end of the period, included.
     * @returns {ISurvey[]} The oldest first.
     */
    surveys(from: Date, to: Date): ISurvey[] {
        const rows = this._db.prepare(
            'SELECT survey FROM surveys WHERE submitted_at >= ? AND submitted_at <= ? ORDER BY submitted_at, id'
        ).all(from.toISOString(), to.toISOString()) as { survey: string; }[];

        return rows.map(r => surveyOfRow(r.survey));
    }

    /**
     * Marks the patients' own rooms as seen now, so that a room that is seen again unchanged is not swept as old.
     *
     * @param {Record<string, string>} seen - The room each patient was seen in, by verified identity id.
     * @returns {void}
     */
    touchPatientRooms(seen: Record<string, string>): void {
        const touch = this._db.prepare('UPDATE patient_rooms SET updated_at = ? WHERE identity_id = ? AND room = ?');
        const at = new Date().toISOString();

        for (const [ identityId, room ] of Object.entries(seen)) {
            touch.run(at, identityId, room);
        }
    }

    /**
     * Marks the staff's stations as seen now, so that a station that is seen again unchanged is not swept as old.
     *
     * @param {Record<string, string>} seen - The station whose lounge each staff member was seen in, by verified
     * identity id.
     * @returns {void}
     */
    touchStaffStations(seen: Record<string, string>): void {
        const touch = this._db.prepare('UPDATE staff_stations SET updated_at = ? WHERE identity_id = ? AND station = ?');
        const at = new Date().toISOString();

        for (const [ identityId, station ] of Object.entries(seen)) {
            touch.run(at, identityId, station);
        }
    }

    /**
     * Deletes the encounters, moves, patients' own rooms, staff's stations, surveys and audit entries older than a
     * time.
     *
     * @param {Date} cutoff - What is older than this goes.
     * @returns {Object} How many of each.
     */
    sweep(cutoff: Date): ISweepResult {
        const at = cutoff.toISOString();

        return {
            audit: Number(this._db.prepare('DELETE FROM audit WHERE at < ?').run(at).changes),
            bypassDays: Number(this._db.prepare('DELETE FROM nhso_bypass_days WHERE declared_at < ?').run(at).changes),
            consultations: Number(this._db.prepare('DELETE FROM consultations WHERE started_at < ?').run(at).changes),
            encounters: Number(this._db.prepare('DELETE FROM encounters WHERE started_at < ?').run(at).changes),
            moves: Number(this._db.prepare('DELETE FROM moves WHERE started_at < ?').run(at).changes),
            patientRooms: Number(this._db.prepare('DELETE FROM patient_rooms WHERE updated_at < ?').run(at).changes),
            staffStations: Number(this._db.prepare('DELETE FROM staff_stations WHERE updated_at < ?').run(at).changes),
            surveys: Number(this._db.prepare('DELETE FROM surveys WHERE submitted_at < ?').run(at).changes)
        };
    }

    /**
     * Replaces the copy of a day's telemed appointments.
     *
     * @param {string} day - The day, as `YYYY-MM-DD`.
     * @param {ITelemedAppointment[]} appointments - What was read, in order.
     * @param {Date} readAt - When.
     * @returns {void}
     */
    replaceTelemedDay(day: string, appointments: ITelemedAppointment[], readAt: Date): void {
        const insert = this._db.prepare('INSERT INTO telemed_appointments '
            + '(day, hn, name, time, clinic_code, doctor_code) VALUES (?, ?, ?, ?, ?, ?)');

        this._db.exec('BEGIN');
        try {
            this._db.prepare('DELETE FROM telemed_appointments WHERE day = ?').run(day);
            for (const a of appointments) {
                insert.run(day, a.hn, a.name, a.time ?? null, a.clinicCode, a.doctorCode);
            }
            this._db.prepare('INSERT OR REPLACE INTO telemed_reads (day, read_at, failed) VALUES (?, ?, 0)')
                .run(day, readAt.toISOString());
            this._db.exec('COMMIT');
        } catch (error) {
            this._db.exec('ROLLBACK');
            throw error;
        }
    }

    /**
     * Notes that the last read of a day failed.
     *
     * @param {string} day - The day.
     * @returns {void}
     */
    noteTelemedReadFailed(day: string): void {
        this._db.prepare('INSERT INTO telemed_reads (day, read_at, failed) VALUES (?, NULL, 1) '
            + 'ON CONFLICT (day) DO UPDATE SET failed = 1').run(day);
    }

    /**
     * Reads the copy of a day.
     *
     * @param {string} day - The day.
     * @returns {ITelemedDay}
     */
    telemedDay(day: string): ITelemedDay {
        const rows = this._db.prepare('SELECT * FROM telemed_appointments WHERE day = ? ORDER BY id').all(day);
        const read = this._db.prepare('SELECT * FROM telemed_reads WHERE day = ?').get(day);

        return telemedDayOfRows(rows as unknown as ITelemedAppointmentRow[],
            read as unknown as ITelemedReadRow | undefined);
    }

    /**
     * Deletes every day before a day.
     *
     * @param {string} day - The first day to keep.
     * @returns {number} How many appointments.
     */
    deleteTelemedDaysBefore(day: string): number {
        this._db.prepare('DELETE FROM telemed_reads WHERE day < ?').run(day);

        return Number(this._db.prepare('DELETE FROM telemed_appointments WHERE day < ?').run(day).changes);
    }

    /**
     * Takes the active place: with a single SQLite file there is only one instance.
     *
     * @returns {boolean}
     */
    acquireActive(): boolean {
        return true;
    }

    /**
     * Whether this instance is the active one.
     *
     * @returns {boolean}
     */
    holdsActive(): boolean {
        return true;
    }

    /**
     * Checks that the database accepts a write, by one that changes nothing.
     *
     * @returns {void}
     */
    checkWritable(): void {
        try {
            this._db.exec('DELETE FROM audit WHERE id = 0');
        } catch (error) {
            throw new DatabaseError((error as Error).message);
        }
    }

    /**
     * Closes the database.
     *
     * @returns {void}
     */
    close(): void {
        this._db.close();
    }
}
