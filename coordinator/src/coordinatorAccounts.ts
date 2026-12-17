/**
 * Keeps the list of who may sign in to the coordinator screen through AuthMedPSU (ADR 0022). AuthMedPSU says who
 * someone is, not that they are a coordinator, and anyone with a faculty account, or ThaID, can sign in there: the list
 * is kept by hand, with the command in `coordinatorAccountsMain.ts`. The command also makes administrators (ADR 0030): it
 * is the way to the first one, and the way back when none is left, so the last-administrator rule does not bind it.
 */
import { type IAccountSnapshot, COMMAND_LINE, accountEntry } from './audit.ts';
import type { ICoordinatorAccount, IStore } from './store.ts';

const USAGE = 'Usage: coordinatorAccountsMain.ts add <staff id> [<name>] | remove <staff id> | admin <staff id> | unadmin <staff id> | list\n';

/**
 * What the audit log keeps of an account.
 *
 * @param {ICoordinatorAccount} account - The account.
 * @returns {IAccountSnapshot}
 */
function snapshot(account: ICoordinatorAccount): IAccountSnapshot {
    return { administrator: Boolean(account.administrator), ...account.name ? { name: account.name } : {} };
}

/**
 * Says so when a change took the last administrator away.
 *
 * @param {IStore} store - The store, after the change.
 * @param {boolean} hadAdministrator - Whether there was an administrator before it.
 * @returns {string} The warning, or nothing.
 */
function warning(store: IStore, hadAdministrator: boolean): string {
    return hadAdministrator && !store.coordinatorAccounts().some(a => a.administrator)
        ? 'Warning: no administrator is left. Nobody can open the admin page until one is made with `admin <staff id>`.\n'
        : '';
}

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
                    a.signedInAt ? `last signed in ${a.signedInAt.toISOString()}` : 'never signed in',
                    ...a.administrator ? [ 'administrator' ] : [] ].join('\t'))
                    .join('\n') + '\n'
                : 'No coordinator accounts.\n'
        };
    }
    if (command === 'add' && id) {
        const given = name.join(' ').trim();

        if (!store.addCoordinatorAccount({ addedAt: now, ...given ? { name: given } : {}, staffId: id })) {
            return { ok: true, text: `${id} already has an account; nothing changed.\n` };
        }
        store.addAudit(accountEntry({
            action: 'add',
            after: { administrator: false, ...given ? { name: given } : {} },
            at: now,
            before: null,
            issuer: COMMAND_LINE,
            target: id
        }));

        return { ok: true, text: `Added ${id}: they can sign in to the coordinator screen.\n` };
    }
    if (command === 'remove' && id && !name.length) {
        const before = store.coordinatorAccount(id);
        const hadAdministrator = store.coordinatorAccounts().some(a => a.administrator);

        if (!before || !store.removeCoordinatorAccount(id)) {
            return { ok: false, text: `${id} has no account.\n` };
        }
        store.addAudit(accountEntry({ action: 'remove', after: null, at: now, before: snapshot(before), issuer: COMMAND_LINE, target: id }));

        return {
            ok: true,
            text: `Removed ${id}: their next request on the screen is refused.\n${warning(store, hadAdministrator)}`
        };
    }
    if ((command === 'admin' || command === 'unadmin') && id && !name.length) {
        const administrator = command === 'admin';
        const before = store.coordinatorAccount(id);
        const hadAdministrator = store.coordinatorAccounts().some(a => a.administrator);

        if (!before) {
            return { ok: false, text: `${id} has no account.\n` };
        }
        if (Boolean(before.administrator) === administrator) {
            return { ok: true, text: `${id} is ${administrator ? 'already' : 'not'} an administrator; nothing changed.\n` };
        }
        store.setCoordinatorAdministrator(id, administrator);
        store.addAudit(accountEntry({
            action: command,
            after: { ...snapshot(before), administrator },
            at: now,
            before: snapshot(before),
            issuer: COMMAND_LINE,
            target: id
        }));

        return {
            ok: true,
            text: administrator
                ? `${id} is now an administrator.\n`
                : `${id} is no longer an administrator: their next request to the admin page is refused.\n${warning(store, hadAdministrator)}`
        };
    }

    return { ok: false, text: USAGE };
}
