/**
 * Keeps the coordinator service's state in MariaDB (ADR 0015), behind the same interface as the SQLite store.
 */
import type { IAuditEntry } from './audit.ts';
import type { ITelemedAppointment } from './his.ts';
import { DatabaseError, MariaDbClient } from './mariadbClient.ts';
import type { IStatement, StatementResult } from './mariadbWorker.ts';
import { applyMigrations } from './migrations.ts';
import { type IStoredLayout, NO_LAYOUT } from './layoutStorage.ts';
import type { IBypassDay } from './nhso.ts';
import { type ICoordinatorRole, roleOfRow } from './roles.ts';
import type { IState } from './rules.ts';
import type { StoreChange } from './stateChanges.ts';
import {
    type IConsultation,
    type IConsultationRow,
    type ICoordinatorAccount,
    type ICoordinatorAccountRow,
    type IEncounterRow,
    type ILayoutPartRow,
    type IMoveRecord,
    type IRoleRow,
    type IStore,
    type ISweepResult,
    type ITelemedAppointmentRow,
    type ITelemedDay,
    type ITelemedReadRow,
    LAYOUT_PART_COLUMNS,
    auditKindFilter,
    auditOfRow,
    bypassDayOfRow,
    consultationOfRow,
    coordinatorAccountOfRow,
    encounterOfRow,
    layoutPartOfRow,
    layoutPartValues,
    moveOfRow,
    surveyOfRow,
    telemedDayOfRows
} from './store.ts';
import type { ISurvey } from './surveys.ts';

/** Where the coordinator service's MariaDB schema is, and the user that owns it. */
export interface IMariaDbConfig {
    database: string;
    host: string;
    password: string;
    port: number;
    user: string;
}

/**
 * Whether a write changed a row.
 *
 * @param {StatementResult} result - What the write gave.
 * @returns {boolean}
 */
function changed(result: StatementResult): boolean {
    return 'affectedRows' in result && result.affectedRows > 0;
}

/**
 * Makes the statement that writes one change.
 *
 * @param {StoreChange} change - The change.
 * @param {string} now - The time to record on a room or a station, as ISO 8601.
 * @returns {IStatement}
 */
function statementOf(change: StoreChange, now: string): IStatement {
    switch (change.kind) {
    case 'audit':
        return {
            params: [ change.audit.at.toISOString(), JSON.stringify(change.audit) ],
            sql: 'INSERT INTO audit (at, entry) VALUES (?, ?)'
        };
    case 'consultation': {
        const c = change.consultation;

        return {
            params: [ c.id, c.encounterId, c.recorderBot, c.recording ? 1 : 0, c.startedAt.toISOString(), c.endedAt?.toISOString() ?? null ],
            sql: `REPLACE INTO consultations (id, encounter_id, recorder_bot, recording, started_at, ended_at)
                VALUES (?, ?, ?, ?, ?, ?)`
        };
    }
    case 'encounter': {
        const e = change.encounter;

        return {
            params: [ e.id, e.hn, e.stage, e.startedAt.toISOString(), e.stageStartedAt.toISOString(), JSON.stringify(e.history),
                e.unfinished ? 1 : 0, e.pathway, e.visitNumber ?? null, e.center ?? null, e.clinic ?? null, e.doctor ?? null,
                e.questionnaires?.length ? JSON.stringify(e.questionnaires) : null,
                e.videos && Object.keys(e.videos).length ? JSON.stringify(e.videos) : null, e.appointmentTime ?? null,
                e.doneBy ?? null ],
            sql: `REPLACE INTO encounters
                (id, hn, stage, started_at, stage_started_at, history, unfinished, pathway, visit_number, center, clinic,
                    doctor, questionnaires, videos, appointment_time, done_by)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        };
    }
    case 'move':
        return {
            params: [ change.move.id, change.move.startedAt.toISOString(), JSON.stringify(change.move), JSON.stringify(change.record) ],
            sql: 'REPLACE INTO moves (id, started_at, move, record) VALUES (?, ?, ?, ?)'
        };
    case 'patient_room':
        return change.room === undefined
            ? { params: [ change.identityId ], sql: 'DELETE FROM patient_rooms WHERE identity_id = ?' }
            : {
                params: [ change.identityId, change.room, now ],
                sql: 'REPLACE INTO patient_rooms (identity_id, room, updated_at) VALUES (?, ?, ?)'
            };
    case 'staff_station':
        return change.station === undefined
            ? { params: [ change.identityId ], sql: 'DELETE FROM staff_stations WHERE identity_id = ?' }
            : {
                params: [ change.identityId, change.station, now ],
                sql: 'REPLACE INTO staff_stations (identity_id, station, updated_at) VALUES (?, ?, ?)'
            };
    }
}

export class MariaDbStore implements IStore {
    private readonly _client: MariaDbClient;

    /** The named lock that makes an instance the active one. Locks are server-wide, so it names the schema. */
    private readonly _lockName: string;

    /** Whether this instance has tried to take the active place: from then on a write needs it. */
    private _wantsActive = false;

    /** The numbers of the migrations this start applied; empty when the schema was up to date. */
    readonly migrationsApplied: number[];

    /**
     * Connects and brings the schema up to date. It throws when the database cannot be reached.
     *
     * @param {IMariaDbConfig} config - Where the database is.
     */
    constructor(config: IMariaDbConfig) {
        this._client = new MariaDbClient(config);
        this._lockName = `coordinator-active:${config.database}`;
        try {
            this.migrationsApplied = applyMigrations(this._client);
        } catch (error) {
            this._client.close();
            throw error;
        }
    }

    /**
     * Takes the named lock on the one connection, without waiting. It is held until this connection closes, so an
     * instance that stops, or whose connection drops, gives it up and a standby instance can take it.
     *
     * @returns {boolean} Whether this instance holds it now.
     */
    acquireActive(): boolean {
        this._wantsActive = true;

        return this._client.select<{ got: number | null; }>('SELECT GET_LOCK(?, 0) AS got', [ this._lockName ])[0]?.got === 1;
    }

    /**
     * Whether the lock is held by this very connection: after a dropped and remade connection it is not.
     *
     * @throws {DatabaseError} When the database cannot be asked: that is not an answer, and the caller decides how
     * long it may stay unknown.
     * @returns {boolean}
     */
    holdsActive(): boolean {
        const rows = this._client.select<{ held: number | null; }>(
            'SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS held', [ this._lockName ]);

        return rows[0]?.held === 1;
    }

    /**
     * Checks that a write would be accepted: this instance still holds the active place when it took it, and a
     * write that changes nothing goes through.
     *
     * @returns {void}
     */
    checkWritable(): void {
        if (this._wantsActive && !this.holdsActive()) {
            throw new DatabaseError('this instance does not hold the active place');
        }
        this._client.query('DELETE FROM audit WHERE id = 0');
    }

    /**
     * Reads the saved state.
     *
     * @returns {IState}
     */
    load(): IState {
        const rows = this._client.select<IEncounterRow>('SELECT * FROM encounters ORDER BY started_at');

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
     * Reads the consultations of an encounter.
     *
     * @param {string} encounterId - The encounter.
     * @returns {IConsultation[]} The oldest first.
     */
    consultationsOf(encounterId: string): IConsultation[] {
        return this._client.select<IConsultationRow>(
            'SELECT * FROM consultations WHERE encounter_id = ? ORDER BY started_at, id', [ encounterId ]
        ).map(consultationOfRow);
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

        return this._client.select<IConsultationRow>(
            `SELECT * FROM consultations WHERE id IN (${ids.map(() => '?').join(', ')}) ORDER BY started_at, id`, ids
        ).map(consultationOfRow);
    }

    /**
     * Reads the consultations that are recording, or the ones that are not.
     *
     * @param {boolean} recording - Which.
     * @returns {IConsultation[]} The oldest first.
     */
    consultationsByRecording(recording: boolean): IConsultation[] {
        return this._client.select<IConsultationRow>(
            'SELECT * FROM consultations WHERE recording = ? ORDER BY started_at, id', [ recording ? 1 : 0 ]
        ).map(consultationOfRow);
    }

    /**
     * Reads the consultations recording now: recording and not ended.
     *
     * @param {string} [recorderBot] - Only those of this recorder bot; unset, those of every recorder bot.
     * @returns {IConsultation[]} The oldest first.
     */
    consultationsRecordingNow(recorderBot?: string): IConsultation[] {
        return (recorderBot === undefined
            ? this._client.select<IConsultationRow>(
                'SELECT * FROM consultations WHERE recording = 1 AND ended_at IS NULL ORDER BY started_at, id')
            : this._client.select<IConsultationRow>(
                'SELECT * FROM consultations WHERE recording = 1 AND ended_at IS NULL AND recorder_bot = ? ORDER BY started_at, id',
                [ recorderBot ])
        ).map(consultationOfRow);
    }

    /**
     * Reads every consultation.
     *
     * @returns {IConsultation[]} The oldest first.
     */
    allConsultations(): IConsultation[] {
        return this._client.select<IConsultationRow>('SELECT * FROM consultations ORDER BY started_at, id').map(consultationOfRow);
    }

    /**
     * Reads where each patient's own room is, by verified identity id.
     *
     * @returns {Record<string, string>}
     */
    patientRooms(): Record<string, string> {
        const rows = this._client.select<{ identity_id: string; room: string; }>('SELECT identity_id, room FROM patient_rooms');

        return Object.fromEntries(rows.map(r => [ r.identity_id, r.room ]));
    }

    /**
     * Reads the station of each staff member, by verified identity id.
     *
     * @returns {Record<string, string>}
     */
    staffStations(): Record<string, string> {
        const rows = this._client.select<{ identity_id: string; station: string; }>('SELECT identity_id, station FROM staff_stations');

        return Object.fromEntries(rows.map(r => [ r.identity_id, r.station ]));
    }

    /**
     * Writes changes, in order, in one transaction: all of them are saved or none.
     *
     * @param {StoreChange[]} changes - What to write.
     * @returns {void}
     */
    apply(changes: StoreChange[]): void {
        const now = new Date().toISOString();

        this._client.batch(changes.map(change => statementOf(change, now)));
    }

    /**
     * Adds an entry to the audit log.
     *
     * @param {IAuditEntry} entry - The entry.
     * @returns {void}
     */
    addAudit(entry: IAuditEntry): void {
        this.apply([ { audit: entry, kind: 'audit' } ]);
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

        return this._client.select<{ entry: string; }>(`SELECT entry FROM audit ${where} ORDER BY at DESC, id DESC LIMIT ?`,
            [ ...params, limit ]).map(r => auditOfRow(r.entry)).filter(e => !kinds || kinds.includes(e.kind));
    }

    /**
     * Keeps a satisfaction survey.
     *
     * @param {ISurvey} survey - The survey.
     * @returns {void}
     */
    addSurvey(survey: ISurvey): void {
        this._client.query('INSERT INTO surveys (id, submitted_at, survey) VALUES (?, ?, ?)',
            [ survey.id, survey.submittedAt.toISOString(), JSON.stringify(survey) ]);
    }

    /**
     * Keeps an NHSO bypass day, or its cancelling.
     *
     * @param {IBypassDay} day - The day.
     * @returns {void}
     */
    putBypassDay(day: IBypassDay): void {
        this._client.query('INSERT INTO nhso_bypass_days (day, declared_at, record) VALUES (?, ?, ?) '
            + 'ON DUPLICATE KEY UPDATE declared_at = VALUES(declared_at), record = VALUES(record)',
        [ day.day, day.declaredAt.toISOString(), JSON.stringify(day) ]);
    }

    /**
     * Lets a staff member sign in to the coordinator screen.
     *
     * @param {Object} account - The staff id, when, and a name if one is known.
     * @returns {boolean} Whether it was added.
     */
    addCoordinatorAccount(account: { addedAt: Date; name?: string; staffId: string; }): boolean {
        return changed(this._client.query('INSERT IGNORE INTO coordinator_accounts (staff_id, name, added_at) VALUES (?, ?, ?)',
            [ account.staffId, account.name ?? null, account.addedAt.toISOString() ]));
    }

    /**
     * Reads the coordinator account of a staff id.
     *
     * @param {string} staffId - The staff id.
     * @returns {ICoordinatorAccount|undefined}
     */
    coordinatorAccount(staffId: string): ICoordinatorAccount | undefined {
        const [ row ] = this._client.select<ICoordinatorAccountRow>('SELECT * FROM coordinator_accounts WHERE staff_id = ?',
            [ staffId ]);

        return row && coordinatorAccountOfRow(row);
    }

    /**
     * Reads every coordinator account.
     *
     * @returns {ICoordinatorAccount[]} By staff id.
     */
    coordinatorAccounts(): ICoordinatorAccount[] {
        return this._client.select<ICoordinatorAccountRow>('SELECT * FROM coordinator_accounts ORDER BY staff_id')
            .map(coordinatorAccountOfRow);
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
        this._client.query('UPDATE coordinator_accounts SET name = COALESCE(?, name), signed_in_at = ? WHERE staff_id = ?',
            [ name ?? null, at.toISOString(), staffId ]);
    }

    /**
     * Stops a staff member from signing in to the coordinator screen.
     *
     * @param {string} staffId - The staff id.
     * @returns {boolean} Whether there was such an account.
     */
    removeCoordinatorAccount(staffId: string): boolean {
        this._client.query('DELETE FROM coordinator_role_holders WHERE staff_id = ?', [ staffId ]);

        return changed(this._client.query('DELETE FROM coordinator_accounts WHERE staff_id = ?', [ staffId ]));
    }

    /**
     * Whether the access migration has run.
     *
     * @returns {boolean}
     */
    accessMigrated(): boolean {
        return this._client.select('SELECT 1 FROM coordinator_access WHERE id = 1').length > 0;
    }

    /**
     * Makes a coordinator role.
     *
     * @param {ICoordinatorRole} role - The role.
     * @returns {boolean} Whether it was made.
     */
    addCoordinatorRole(role: ICoordinatorRole): boolean {
        return changed(this._client.query('INSERT IGNORE INTO coordinator_roles (id, name, viewing, acting) VALUES (?, ?, ?, ?)',
            [ role.id, role.name, JSON.stringify(role.viewing), JSON.stringify(role.acting) ]));
    }

    /**
     * Reads a coordinator role.
     *
     * @param {string} id - Its id.
     * @returns {ICoordinatorRole|undefined}
     */
    coordinatorRole(id: string): ICoordinatorRole | undefined {
        const [ row ] = this._client.select<IRoleRow>('SELECT * FROM coordinator_roles WHERE id = ?', [ id ]);

        return row && roleOfRow(row);
    }

    /**
     * Reads every coordinator role.
     *
     * @returns {ICoordinatorRole[]} By name.
     */
    coordinatorRoles(): ICoordinatorRole[] {
        return this._client.select<IRoleRow>('SELECT * FROM coordinator_roles ORDER BY name').map(roleOfRow);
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
        this._client.query('INSERT IGNORE INTO coordinator_role_holders (staff_id, role_id) VALUES (?, ?)', [ staffId, roleId ]);

        return true;
    }

    /**
     * Runs the access migration, in one transaction.
     *
     * @param {ICoordinatorRole|undefined} role - The role every account is given.
     * @param {Date} at - When.
     * @returns {void}
     */
    migrateAccess(role: ICoordinatorRole | undefined, at: Date): void {
        this._client.batch([
            ...role
                ? [
                    {
                        params: [ role.id, role.name, JSON.stringify(role.viewing), JSON.stringify(role.acting) ],
                        sql: 'INSERT IGNORE INTO coordinator_roles (id, name, viewing, acting) VALUES (?, ?, ?, ?)'
                    },
                    {
                        params: [ role.id ],
                        sql: 'INSERT IGNORE INTO coordinator_role_holders (staff_id, role_id) SELECT staff_id, ? FROM coordinator_accounts'
                    }
                ]
                : [],
            { params: [ at.toISOString() ], sql: 'REPLACE INTO coordinator_access (id, migrated_at) VALUES (1, ?)' }
        ]);
    }

    /**
     * Takes a role from an account.
     *
     * @param {string} staffId - The staff id.
     * @param {string} roleId - The role's id.
     * @returns {boolean} Whether it held it.
     */
    revokeRole(staffId: string, roleId: string): boolean {
        return changed(this._client.query('DELETE FROM coordinator_role_holders WHERE staff_id = ? AND role_id = ?', [ staffId, roleId ]));
    }

    /**
     * Reads the role an account holds.
     *
     * @param {string} staffId - The staff id.
     * @param {string} roleId - The role's id.
     * @returns {ICoordinatorRole|undefined}
     */
    roleHeldBy(staffId: string, roleId: string): ICoordinatorRole | undefined {
        const [ row ] = this._client.select<IRoleRow>('SELECT r.* FROM coordinator_roles r JOIN coordinator_role_holders h '
            + 'ON h.role_id = r.id WHERE h.staff_id = ? AND r.id = ?', [ staffId, roleId ]);

        return row && roleOfRow(row);
    }

    /**
     * Reads the staff ids of the accounts that hold a role.
     *
     * @param {string} roleId - The role's id.
     * @returns {string[]} Sorted.
     */
    roleHolders(roleId: string): string[] {
        return this._client.select<{ staff_id: string; }>('SELECT staff_id FROM coordinator_role_holders WHERE role_id = ? '
            + 'ORDER BY staff_id', [ roleId ]).map(r => r.staff_id);
    }

    /**
     * Deletes a role and takes it from every account that holds it.
     *
     * @param {string} roleId - The role's id.
     * @returns {boolean} Whether there was such a role.
     */
    removeCoordinatorRole(roleId: string): boolean {
        this._client.query('DELETE FROM coordinator_role_holders WHERE role_id = ?', [ roleId ]);

        return changed(this._client.query('DELETE FROM coordinator_roles WHERE id = ?', [ roleId ]));
    }

    /**
     * Changes a role's name, Viewing and Acting.
     *
     * @param {ICoordinatorRole} role - The role, by its id.
     * @returns {boolean} Whether there was such a role.
     */
    updateCoordinatorRole(role: ICoordinatorRole): boolean {
        return changed(this._client.query('UPDATE coordinator_roles SET name = ?, viewing = ?, acting = ? WHERE id = ?',
            [ role.name, JSON.stringify(role.viewing), JSON.stringify(role.acting), role.id ]));
    }

    /**
     * Reads the roles an account holds.
     *
     * @param {string} staffId - The staff id.
     * @returns {ICoordinatorRole[]} By name.
     */
    rolesOf(staffId: string): ICoordinatorRole[] {
        return this._client.select<IRoleRow>('SELECT r.* FROM coordinator_roles r JOIN coordinator_role_holders h '
            + 'ON h.role_id = r.id WHERE h.staff_id = ? ORDER BY r.name', [ staffId ]).map(roleOfRow);
    }

    /**
     * Reads the layout.
     *
     * @returns {IStoredLayout}
     */
    layout(): IStoredLayout {
        const [ row ] = this._client.select<{ version: number | bigint; }>('SELECT version FROM layout_version WHERE id = 1');

        if (!row) {
            return NO_LAYOUT;
        }

        const rows = this._client.select<ILayoutPartRow>(`SELECT ${LAYOUT_PART_COLUMNS} FROM layout_parts ORDER BY kind, scope, position, id`);

        return { parts: rows.map(layoutPartOfRow), version: Number(row.version) };
    }

    /**
     * Saves the whole layout and the audit entries of the change, in one transaction.
     *
     * @param {IStoredLayout} layout - The parts and the version.
     * @param {IAuditEntry[]} audit - What to log with it.
     * @returns {void}
     */
    saveLayout(layout: IStoredLayout, audit: IAuditEntry[] = []): void {
        this._client.batch([
            { params: [], sql: 'DELETE FROM layout_parts' },
            ...layout.parts.map(part => {
                return {
                    params: layoutPartValues(part),
                    sql: `INSERT INTO layout_parts (${LAYOUT_PART_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
                };
            }),
            { params: [ layout.version ], sql: 'REPLACE INTO layout_version (id, version) VALUES (1, ?)' },
            ...audit.map(entry => statementOf({ audit: entry, kind: 'audit' }, new Date().toISOString()))
        ]);
    }

    /**
     * Sets or clears the administrator flag of an account.
     *
     * @param {string} staffId - The staff id.
     * @param {boolean} administrator - The flag.
     * @returns {boolean} Whether there was such an account.
     */
    setCoordinatorAdministrator(staffId: string, administrator: boolean): boolean {
        // Asked first: an UPDATE that sets a flag already set may count no row, and it must still say there was one.
        if (!this.coordinatorAccount(staffId)) {
            return false;
        }
        this._client.query('UPDATE coordinator_accounts SET administrator = ? WHERE staff_id = ?', [ administrator ? 1 : 0, staffId ]);

        return true;
    }

    /**
     * Reads the NHSO bypass days from one day to another.
     *
     * @param {string} from - The first day, as `YYYY-MM-DD`, included.
     * @param {string} to - The last day, included.
     * @returns {IBypassDay[]} The earliest first.
     */
    bypassDays(from: string, to: string): IBypassDay[] {
        return this._client.select<{ record: string; }>(
            'SELECT record FROM nhso_bypass_days WHERE day >= ? AND day <= ? ORDER BY day', [ from, to ]
        ).map(r => bypassDayOfRow(r.record));
    }

    /**
     * Reads the satisfaction surveys submitted in a period.
     *
     * @param {Date} from - The start of the period, included.
     * @param {Date} to - The end of the period, included.
     * @returns {ISurvey[]} The oldest first.
     */
    surveys(from: Date, to: Date): ISurvey[] {
        return this._client.select<{ survey: string; }>(
            'SELECT survey FROM surveys WHERE submitted_at >= ? AND submitted_at <= ? ORDER BY submitted_at, id',
            [ from.toISOString(), to.toISOString() ]
        ).map(r => surveyOfRow(r.survey));
    }

    /**
     * Marks the patients' own rooms as seen now, so that a room that is seen again unchanged is not swept as old.
     *
     * @param {Record<string, string>} seen - The room each patient was seen in, by verified identity id.
     * @returns {void}
     */
    touchPatientRooms(seen: Record<string, string>): void {
        const at = new Date().toISOString();

        this._client.batch(Object.entries(seen).map(([ identityId, room ]) => {
            return { params: [ at, identityId, room ], sql: 'UPDATE patient_rooms SET updated_at = ? WHERE identity_id = ? AND room = ?' };
        }));
    }

    /**
     * Marks the staff's stations as seen now, so that a station that is seen again unchanged is not swept as old.
     *
     * @param {Record<string, string>} seen - The station whose lounge each staff member was seen in, by verified
     * identity id.
     * @returns {void}
     */
    touchStaffStations(seen: Record<string, string>): void {
        const at = new Date().toISOString();

        this._client.batch(Object.entries(seen).map(([ identityId, station ]) => {
            return {
                params: [ at, identityId, station ],
                sql: 'UPDATE staff_stations SET updated_at = ? WHERE identity_id = ? AND station = ?'
            };
        }));
    }

    /**
     * Deletes the encounters, moves, patients' own rooms, staff's stations, surveys, consultations and audit entries
     * older than a time.
     *
     * @param {Date} cutoff - What is older than this goes.
     * @returns {ISweepResult} How many of each.
     */
    sweep(cutoff: Date): ISweepResult {
        const at = cutoff.toISOString();
        const tables: [ keyof ISweepResult, string, string ][] = [
            [ 'audit', 'audit', 'at' ],
            [ 'bypassDays', 'nhso_bypass_days', 'declared_at' ],
            [ 'consultations', 'consultations', 'started_at' ],
            [ 'encounters', 'encounters', 'started_at' ],
            [ 'moves', 'moves', 'started_at' ],
            [ 'patientRooms', 'patient_rooms', 'updated_at' ],
            [ 'staffStations', 'staff_stations', 'updated_at' ],
            [ 'surveys', 'surveys', 'submitted_at' ]
        ];
        const results = this._client.batch(tables.map(([ , table, column ]) => {
            return { params: [ at ], sql: `DELETE FROM ${table} WHERE ${column} < ?` };
        }));

        return Object.fromEntries(tables.map(([ key ], i) => [ key, 'affectedRows' in results[i] ? results[i].affectedRows : 0 ])) as
            ISweepResult;
    }

    /**
     * Replaces the copy of a day's telemed appointments, in one transaction.
     *
     * @param {string} day - The day, as `YYYY-MM-DD`.
     * @param {ITelemedAppointment[]} appointments - What was read, in order.
     * @param {Date} readAt - When.
     * @returns {void}
     */
    replaceTelemedDay(day: string, appointments: ITelemedAppointment[], readAt: Date): void {
        this._client.batch([
            { params: [ day ], sql: 'DELETE FROM telemed_appointments WHERE day = ?' },
            ...appointments.map(a => {
                return {
                    params: [ day, a.hn, a.name, a.time ?? null, a.clinicCode, a.doctorCode ],
                    sql: 'INSERT INTO telemed_appointments (day, hn, name, time, clinic_code, doctor_code) '
                        + 'VALUES (?, ?, ?, ?, ?, ?)'
                };
            }),
            {
                params: [ day, readAt.toISOString() ],
                sql: 'REPLACE INTO telemed_reads (day, read_at, failed) VALUES (?, ?, 0)'
            }
        ]);
    }

    /**
     * Notes that the last read of a day failed.
     *
     * @param {string} day - The day.
     * @returns {void}
     */
    noteTelemedReadFailed(day: string): void {
        this._client.query('INSERT INTO telemed_reads (day, read_at, failed) VALUES (?, NULL, 1) '
            + 'ON DUPLICATE KEY UPDATE failed = 1', [ day ]);
    }

    /**
     * Reads the copy of a day.
     *
     * @param {string} day - The day.
     * @returns {ITelemedDay}
     */
    telemedDay(day: string): ITelemedDay {
        return telemedDayOfRows(
            this._client.select<ITelemedAppointmentRow>(
                'SELECT * FROM telemed_appointments WHERE day = ? ORDER BY id', [ day ]),
            this._client.select<ITelemedReadRow>('SELECT * FROM telemed_reads WHERE day = ?', [ day ])[0]);
    }

    /**
     * Deletes every day before a day.
     *
     * @param {string} day - The first day to keep.
     * @returns {number} How many appointments.
     */
    deleteTelemedDaysBefore(day: string): number {
        const [ , appointments ] = this._client.batch([
            { params: [ day ], sql: 'DELETE FROM telemed_reads WHERE day < ?' },
            { params: [ day ], sql: 'DELETE FROM telemed_appointments WHERE day < ?' }
        ]);

        return 'affectedRows' in appointments ? appointments.affectedRows : 0;
    }

    /**
     * Closes the connection.
     *
     * @returns {void}
     */
    close(): void {
        this._client.close();
    }

    /**
     * Reads the saved moves with their records.
     *
     * @returns {Object[]}
     */
    private _loadMoves() {
        return this._client.select<{ move: string; record: string; }>('SELECT move, record FROM moves ORDER BY started_at')
            .map(r => moveOfRow(r.move, r.record));
    }
}
