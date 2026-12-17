/**
 * Copies everything one store holds into another: the one-off move of a deployment from SQLite to MariaDB (ADR 0015).
 */
import { holdsLayout } from './layoutStorage.ts';
import type { IStore } from './store.ts';

/** How many writes go in one transaction. */
const BATCH = 500;

/** Later than any survey: ISO 8601 text compares as text only up to the year 9999. */
const FAR_FUTURE = new Date('9999-12-31T23:59:59.999Z');

/** Before and after any NHSO bypass day: days compare as text. */
const FIRST_DAY = '0000-01-01';
const LAST_DAY = '9999-12-31';

/** How many of each were copied. */
export interface ICopyCounts {
    accounts: number;
    audit: number;
    bypassDays: number;
    consultations: number;
    encounters: number;
    layoutParts: number;
    moves: number;
    roles: number;
    surveys: number;
}

/**
 * Copies every encounter, move, audit entry, survey, consultation, NHSO bypass day and part of the layout, and the patients' rooms and
 * staff's stations, from a store into an empty one. It refuses a target that already holds something, so that running
 * it twice does not write the audit log twice.
 *
 * @param {IStore} source - The store to copy from.
 * @param {IStore} target - The store to copy into.
 * @returns {ICopyCounts}
 */
export function copyStore(source: IStore, target: IStore): ICopyCounts {
    const held = target.load();

    if (held.encounters.length || held.moves.length || target.audit(1).length || target.allConsultations().length
            || target.surveys(new Date(0), FAR_FUTURE).length || target.bypassDays(FIRST_DAY, LAST_DAY).length
            || holdsLayout(target.layout()) || target.coordinatorAccounts().length || target.coordinatorRoles().length) {
        throw new Error('the target database already holds encounters, moves, audit entries, surveys, consultations, '
            + 'NHSO bypass days, a layout, coordinator accounts or roles');
    }

    const state = source.load();
    const records = source.loadMoveRecords();
    const consultations = source.allConsultations();
    const surveys = source.surveys(new Date(0), FAR_FUTURE);
    const bypassDays = source.bypassDays(FIRST_DAY, LAST_DAY);
    const layout = source.layout();
    const accounts = source.coordinatorAccounts();
    const roles = source.coordinatorRoles();

    // The newest first is what the store gives; the audit log is written oldest first, to keep its order.
    const audit = source.audit(Number.MAX_SAFE_INTEGER).reverse();

    target.apply([
        ...state.encounters.map(encounter => ({ encounter, kind: 'encounter' as const })),
        ...state.moves.map(move => ({ kind: 'move' as const, move, record: records.get(move.id) as never })),
        ...consultations.map(consultation => ({ consultation, kind: 'consultation' as const })),
        ...Object.entries(state.patientRooms).map(([ identityId, room ]) => ({ identityId, kind: 'patient_room' as const, room })),
        ...Object.entries(state.staffStations).map(([ identityId, station ]) => ({ identityId, kind: 'staff_station' as const, station }))
    ]);

    for (let i = 0; i < audit.length; i += BATCH) {
        target.apply(audit.slice(i, i + BATCH).map(entry => ({ audit: entry, kind: 'audit' as const })));
    }
    for (const survey of surveys) {
        target.addSurvey(survey);
    }
    for (const day of bypassDays) {
        target.putBypassDay(day);
    }
    if (holdsLayout(layout)) {
        target.saveLayout(layout);
    }
    for (const account of accounts) {
        target.addCoordinatorAccount({ addedAt: account.addedAt, name: account.name, staffId: account.staffId });
        if (account.administrator) {
            target.setCoordinatorAdministrator(account.staffId, true);
        }
        if (account.signedInAt) {
            target.noteCoordinatorSignIn(account.staffId, undefined, account.signedInAt);
        }
    }
    for (const role of roles) {
        target.addCoordinatorRole(role);
        for (const staffId of source.roleHolders(role.id)) {
            target.grantRole(staffId, role.id);
        }
    }

    // Marked as done, so that the service does not give every account the role of all centers over what was copied.
    if (source.accessMigrated()) {
        target.migrateAccess(undefined, new Date());
    }

    return {
        accounts: accounts.length,
        audit: audit.length,
        bypassDays: bypassDays.length,
        consultations: consultations.length,
        encounters: state.encounters.length,
        layoutParts: layout.parts.length,
        moves: state.moves.length,
        roles: roles.length,
        surveys: surveys.length
    };
}
