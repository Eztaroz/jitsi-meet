/**
 * Coordinator roles (ADR 0030): a name, and what the role sees (Viewing) and may do (Acting), each a list of centers
 * times a list of stage ids. An account holds several roles and works in one at a time.
 */
import { holdsLayout } from './layoutStorage.ts';
import { log } from './log.ts';
import { allStages } from './pathways.ts';
import type { ILayout } from './rooms.ts';
import type { IStore } from './store.ts';

/** A list of centers times a list of stage ids. */
export interface IRoleScope {
    centers: string[];
    stages: string[];
}

/** A coordinator role. Acting lies within Viewing. */
export interface ICoordinatorRole {
    acting: IRoleScope;
    id: string;
    name: string;
    viewing: IRoleScope;
}

/** The name of the role the access migration gives every account that exists then. */
export const ALL_ROLE_NAME = 'All centers and stages';

/** Its id. */
export const ALL_ROLE_ID = 'all-centers-and-stages';

/**
 * The role that covers every center and stage of a layout, as a snapshot: a center or stage added later is not in it.
 *
 * @param {ILayout} layout - The layout now.
 * @returns {ICoordinatorRole}
 */
export function allCentersAndStages(layout: ILayout): ICoordinatorRole {
    const scope = (): IRoleScope => ({ centers: layout.centers.map(c => c.id), stages: allStages(layout).map(s => s.id) });

    return { acting: scope(), id: ALL_ROLE_ID, name: ALL_ROLE_NAME, viewing: scope() };
}

/**
 * Reads a role back from what its row keeps.
 *
 * @param {Object} r - The row's columns.
 * @returns {ICoordinatorRole}
 */
export function roleOfRow(r: { acting: string; id: string; name: string; viewing: string; }): ICoordinatorRole {
    return { acting: JSON.parse(r.acting) as IRoleScope, id: r.id, name: r.name, viewing: JSON.parse(r.viewing) as IRoleScope };
}

/**
 * The access migration (ADR 0030): gives every account that exists the one role `All centers and stages`, built from the
 * layout in the database now, Viewing and Acting both. It runs once, when the service starts and finds it has not been
 * done; a database with no accounts is marked done and has no role, so accounts added later start with none.
 *
 * It waits for a layout: the seeding command runs before it (ADR 0029), and a snapshot of no layout would cover nothing.
 *
 * @param {IStore} store - The store.
 * @param {Function} layoutOf - The layout the database holds.
 * @param {Date} [now] - When.
 * @returns {boolean} Whether it ran now.
 */
export function migrateAccess(store: IStore, layoutOf: () => ILayout, now = new Date()): boolean {
    if (store.accessMigrated()) {
        return false;
    }

    const accounts = store.coordinatorAccounts();

    if (accounts.length && !holdsLayout(store.layout())) {
        log.warn('the coordinator accounts get no role until the layout is seeded: seed it, then restart the service',
            { accounts: accounts.length });

        return false;
    }
    store.migrateAccess(accounts.length ? allCentersAndStages(layoutOf()) : undefined, now);

    return true;
}
