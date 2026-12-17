/**
 * The coordinator role a request acts in (ADR 0030), carried alongside the request so that every audit entry of the
 * action names it without each method of the service taking the role as one more argument.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const acting = new AsyncLocalStorage<{ role: string; }>();

/**
 * Runs a task in a role: whatever it does, however far down, is audited with the role.
 *
 * @param {string} role - The role's id.
 * @param {Function} task - The task.
 * @returns {Promise<T>}
 */
export function inRole<T>(role: string, task: () => Promise<T>): Promise<T> {
    return acting.run({ role }, task);
}

/**
 * The role the running request acts in.
 *
 * @returns {string|undefined} Nothing for the hospital's system, staff and the command line.
 */
export function currentRole(): string | undefined {
    return acting.getStore()?.role;
}
