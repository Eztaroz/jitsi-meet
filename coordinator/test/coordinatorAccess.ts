/**
 * What the tests of the coordinator screen's API sign in with: the screen takes a session token that names a role the
 * account holds (ADR 0030, ADR 0031), so a test gives an account a role and signs a session in it.
 */
import type { ICoordinatorRole } from '../src/roles.ts';
import { sessionKeyFrom, signSession } from '../src/screenSession.ts';
import type { IStore } from '../src/store.ts';

export const SESSION_KEY = sessionKeyFrom('api-secret');
export const SESSION_TTL_MS = 3600_000;

/** A role that covers whatever a test needs. */
export const ANY_ROLE: ICoordinatorRole = {
    acting: { centers: [], stages: [] },
    id: 'test-role',
    name: 'Test role',
    viewing: { centers: [], stages: [] }
};

/**
 * How the screen's routes make and check session tokens over a store.
 *
 * @param {IStore} store - The store.
 * @returns {Object}
 */
export function sessionsOver(store: IStore) {
    return { accounts: store, sessionKey: SESSION_KEY, sessionTtlMs: SESSION_TTL_MS };
}

/**
 * Gives an account, made if it is not there, a role, and signs a session of it in that role.
 *
 * @param {IStore} store - The store.
 * @param {string} [staffId] - The account.
 * @param {Object} [options] - Options.
 * @param {boolean} [options.administrator] - Make it an administrator.
 * @param {ICoordinatorRole} [options.role] - The role; a role that covers everything by default.
 * @param {string} [options.name] - The name in the token.
 * @returns {string} The session token.
 */
export function signedInWithRole(store: IStore, staffId = 'coord-1', { administrator = false, name, role = ANY_ROLE }: {
    administrator?: boolean;
    name?: string;
    role?: ICoordinatorRole;
} = {}): string {
    store.addCoordinatorAccount({ addedAt: new Date(), staffId });
    if (administrator) {
        store.setCoordinatorAdministrator(staffId, true);
    }
    store.addCoordinatorRole(role);
    store.grantRole(staffId, role.id);

    return signSession({ id: staffId, ...name ? { name } : {}, role: role.id }, SESSION_KEY, SESSION_TTL_MS);
}
