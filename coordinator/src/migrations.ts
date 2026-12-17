/**
 * The numbered schema migrations of the coordinator service's MariaDB (ADR 0015). The service applies the ones the
 * database has not had yet when it starts, and records each in `schema_migrations`, so its database user needs rights
 * on its own schema only and nobody runs a script at a release.
 *
 * Never edit a migration that has been released: add a new one at the end, with the next number.
 *
 * Dates are kept as ISO 8601 text in UTC, as in SQLite, so that they compare as text and read back the same.
 */
import type { MariaDbClient } from './mariadbClient.ts';

export interface IMigration {

    /** The number, from 1 and without gaps. */
    id: number;
    name: string;
    statements: string[];
}

const TABLE = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin';

export const MIGRATIONS: IMigration[] = [
    {
        id: 1,
        name: 'the first schema: encounters, moves, audit entries, surveys and consultations',
        statements: [
            `CREATE TABLE encounters (
                id VARCHAR(255) NOT NULL PRIMARY KEY,
                hn VARCHAR(255) NOT NULL,
                stage VARCHAR(255) NOT NULL,
                started_at VARCHAR(30) NOT NULL,
                stage_started_at VARCHAR(30) NULL,
                history LONGTEXT NULL,
                unfinished TINYINT NULL,
                pathway VARCHAR(255) NULL,
                visit_number VARCHAR(255) NULL,
                center VARCHAR(255) NULL,
                clinic VARCHAR(255) NULL,
                doctor VARCHAR(255) NULL,
                questionnaires LONGTEXT NULL,
                videos LONGTEXT NULL,
                KEY encounters_started_at (started_at)
            ) ${TABLE}`,
            `CREATE TABLE audit (
                id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                at VARCHAR(30) NOT NULL,
                entry LONGTEXT NOT NULL,
                KEY audit_at (at)
            ) ${TABLE}`,
            `CREATE TABLE moves (
                id VARCHAR(255) NOT NULL PRIMARY KEY,
                started_at VARCHAR(30) NOT NULL,
                move LONGTEXT NOT NULL,
                record LONGTEXT NOT NULL,
                KEY moves_started_at (started_at)
            ) ${TABLE}`,
            `CREATE TABLE patient_rooms (
                identity_id VARCHAR(255) NOT NULL PRIMARY KEY,
                room VARCHAR(255) NOT NULL,
                updated_at VARCHAR(30) NOT NULL
            ) ${TABLE}`,
            `CREATE TABLE staff_stations (
                identity_id VARCHAR(255) NOT NULL PRIMARY KEY,
                station VARCHAR(255) NOT NULL,
                updated_at VARCHAR(30) NOT NULL
            ) ${TABLE}`,
            `CREATE TABLE surveys (
                id VARCHAR(255) NOT NULL PRIMARY KEY,
                submitted_at VARCHAR(30) NOT NULL,
                survey LONGTEXT NOT NULL,
                KEY surveys_submitted_at (submitted_at)
            ) ${TABLE}`,
            `CREATE TABLE consultations (
                id VARCHAR(255) NOT NULL PRIMARY KEY,
                encounter_id VARCHAR(255) NOT NULL,
                recorder_bot VARCHAR(255) NOT NULL,
                recording TINYINT NOT NULL,
                started_at VARCHAR(30) NOT NULL,
                KEY consultations_encounter (encounter_id),
                KEY consultations_started_at (started_at)
            ) ${TABLE}`
        ]
    },
    {
        id: 2,
        name: 'when a consultation ended, so that an ended one is never taken over',
        statements: [
            'ALTER TABLE consultations ADD COLUMN ended_at VARCHAR(30) NULL',
            'CREATE INDEX consultations_recorder_bot ON consultations (recorder_bot)'
        ]
    },
    {
        id: 3,
        name: 'the NHSO bypass days (ADR 0020)',
        statements: [
            `CREATE TABLE nhso_bypass_days (
                day VARCHAR(10) NOT NULL PRIMARY KEY,
                declared_at VARCHAR(30) NOT NULL,
                record LONGTEXT NOT NULL,
                KEY nhso_bypass_days_declared_at (declared_at)
            ) ${TABLE}`
        ]
    },
    {
        id: 4,
        name: 'the time of the appointment an encounter started from (ADR 0019)',
        statements: [
            'ALTER TABLE encounters ADD COLUMN appointment_time VARCHAR(5) NULL'
        ]
    },
    {
        id: 5,
        name: 'the staff who may sign in to the coordinator screen through AuthMedPSU (ADR 0022)',
        statements: [
            // Never swept: an account lasts until it is removed.
            `CREATE TABLE coordinator_accounts (
                staff_id VARCHAR(64) NOT NULL PRIMARY KEY,
                name VARCHAR(255) NULL,
                added_at VARCHAR(30) NOT NULL,
                signed_in_at VARCHAR(30) NULL
            ) ${TABLE}`
        ]
    },
    {
        id: 6,
        name: 'the telemed appointments of the day, and how the HIS was last read for them (ADR 0026)',
        statements: [
            `CREATE TABLE telemed_appointments (
                id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                day VARCHAR(10) NOT NULL,
                hn VARCHAR(255) NOT NULL,
                name VARCHAR(255) NOT NULL,
                time VARCHAR(5) NULL,
                clinic_code VARCHAR(255) NOT NULL,
                doctor_code BIGINT NOT NULL,
                KEY telemed_appointments_day (day)
            ) ${TABLE}`,
            `CREATE TABLE telemed_reads (
                day VARCHAR(10) NOT NULL PRIMARY KEY,
                read_at VARCHAR(30) NULL,
                failed TINYINT NOT NULL
            ) ${TABLE}`
        ]
    },
    {
        id: 7,
        name: 'the administrator flag of a coordinator account (ADR 0030)',
        statements: [
            // Existing accounts are not administrators.
            'ALTER TABLE coordinator_accounts ADD COLUMN administrator TINYINT NOT NULL DEFAULT 0'
        ]
    },
    {
        id: 8,
        name: 'who marked an encounter done, kept until it is reopened (ADR 0032)',
        statements: [
            'ALTER TABLE encounters ADD COLUMN done_by VARCHAR(255) NULL'
        ]
    },
    {
        id: 9,
        name: 'the layout: its parts, removed ones kept, and its version (ADR 0029)',
        statements: [
            `CREATE TABLE layout_parts (
                kind VARCHAR(32) NOT NULL,
                scope VARCHAR(255) NOT NULL,
                id VARCHAR(255) NOT NULL,
                position INT NOT NULL,
                name VARCHAR(255) NULL,
                data LONGTEXT NOT NULL,
                removed_at VARCHAR(30) NULL,
                removed_by VARCHAR(255) NULL,
                PRIMARY KEY (kind, scope, id)
            ) ${TABLE}`,
            `CREATE TABLE layout_version (
                id INT NOT NULL PRIMARY KEY,
                version INT NOT NULL
            ) ${TABLE}`
        ]
    },
    {
        id: 10,
        name: 'coordinator roles, who holds them, and whether the access migration ran (ADR 0030)',
        statements: [
            // Viewing and Acting are JSON text: a list of centers and a list of stage ids each.
            `CREATE TABLE coordinator_roles (
                id VARCHAR(255) NOT NULL PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                viewing LONGTEXT NOT NULL,
                acting LONGTEXT NOT NULL,
                UNIQUE KEY coordinator_roles_name (name)
            ) ${TABLE}`,
            `CREATE TABLE coordinator_role_holders (
                staff_id VARCHAR(64) NOT NULL,
                role_id VARCHAR(255) NOT NULL,
                PRIMARY KEY (staff_id, role_id),
                KEY coordinator_role_holders_role (role_id)
            ) ${TABLE}`,

            // The accounts that exist are given their role by the service when it starts, from the layout then in the
            // database (the seeding command runs first, ADR 0029); this row says it was done.
            `CREATE TABLE coordinator_access (
                id INT NOT NULL PRIMARY KEY,
                migrated_at VARCHAR(30) NOT NULL
            ) ${TABLE}`
        ]
    }
];

/** The name of the lock that keeps two instances from migrating at the same moment. */
const MIGRATION_LOCK = 'coordinator_schema_migrations';

/**
 * Applies the migrations the database has not had yet, in order, and records each.
 *
 * MariaDB cannot roll a schema change back, so a migration that fails half-way stops the start and is not recorded:
 * fix it by hand, as the database team would any failed change.
 *
 * @param {MariaDbClient} client - The connection.
 * @param {IMigration[]} migrations - The migrations; the service's own, unless a test brings others.
 * @returns {number[]} The numbers of those applied now.
 */
export function applyMigrations(client: MariaDbClient, migrations: IMigration[] = MIGRATIONS): number[] {
    // A standby instance that starts with the active one waits here until the other is done, and then finds nothing to do.
    const [ { got } ] = client.select<{ got: number; }>('SELECT GET_LOCK(?, 60) AS got', [ MIGRATION_LOCK ]);

    if (Number(got) !== 1) {
        throw new Error('another instance is migrating the database and did not finish in time');
    }

    try {
        client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
            id INT NOT NULL PRIMARY KEY,
            name VARCHAR(255) NOT NULL,
            applied_at VARCHAR(30) NOT NULL
        ) ${TABLE}`);

        const done = new Set(client.select<{ id: number; }>('SELECT id FROM schema_migrations').map(r => Number(r.id)));
        const applied: number[] = [];

        for (const migration of migrations) {
            if (done.has(migration.id)) {
                continue;
            }
            for (const sql of migration.statements) {
                client.query(sql);
            }
            client.query('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)',
                [ migration.id, migration.name, new Date().toISOString() ]);
            applied.push(migration.id);
        }

        return applied;
    } finally {
        client.query('SELECT RELEASE_LOCK(?)', [ MIGRATION_LOCK ]);
    }
}
