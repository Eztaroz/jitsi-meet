/**
 * Keeps the list of who may sign in to the coordinator screen through AuthMedPSU (ADR 0022). AuthMedPSU says who
 * someone is, not that they are a coordinator, and anyone with a faculty account, or ThaID, can sign in there: the list
 * is kept by hand, with the command in `coordinatorAccountsMain.ts`.
 */
import type { IStore } from './store.ts';

const USAGE = 'Usage: coordinatorAccountsMain.ts add <staff id> [<name>] | remove <staff id> | list\n';

/**
 * Runs one command against a store.
 *
 * @param {IStore} store - The store.
 * @param {string[]} args - The command and its arguments.
 * @param {Date} now - When.
 * @returns {Object} What to print, and whether it went as asked.
 */
export function runCoordinatorAccounts(store: IStore, args: string[], now = new Date()): { ok: boolean; text: string; } {
    const [ command, staffId = '', ...name ] = args;
    const id = staffId.trim();

    if (command === 'list' && !id) {
        const accounts = store.coordinatorAccounts();

        return {
            ok: true,
            text: accounts.length
                ? accounts.map(a => [ a.staffId, a.name ?? '-', `added ${a.addedAt.toISOString()}`,
                    a.signedInAt ? `last signed in ${a.signedInAt.toISOString()}` : 'never signed in' ].join('\t'))
                    .join('\n') + '\n'
                : 'No coordinator accounts.\n'
        };
    }
    if (command === 'add' && id) {
        const given = name.join(' ').trim();

        return store.addCoordinatorAccount({ addedAt: now, ...given ? { name: given } : {}, staffId: id })
            ? { ok: true, text: `Added ${id}: they can sign in to the coordinator screen.\n` }
            : { ok: true, text: `${id} already has an account; nothing changed.\n` };
    }
    if (command === 'remove' && id && !name.length) {
        return store.removeCoordinatorAccount(id)
            ? { ok: true, text: `Removed ${id}: their next request on the screen is refused.\n` }
            : { ok: false, text: `${id} has no account.\n` };
    }

    return { ok: false, text: USAGE };
}

