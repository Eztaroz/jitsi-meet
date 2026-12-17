/**
 * The admin page at `/admin`, and the API behind it under `/admin/api/` (ADR 0030). The page and its files are only a
 * frame, public like the screen's; the API opens to a session token of an administrator and to nothing else, the
 * hospital issuer's token included: administering is not something a system's token may do. Every request asks the
 * database whether the account is still an administrator, so taking the flag away refuses the next request.
 */
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';

import { type IAccountSnapshot, type IAuditEntry, accountEntry } from './audit.ts';
import { HttpError, readJson, send } from './http.ts';
import { SignInError } from './screenAuth.ts';
import { isSessionToken, verifySession } from './screenSession.ts';
import type { ICoordinatorAccount, IStore } from './store.ts';

/** The files of the admin page, read once. */
const ADMIN_FILES: Record<string, { body: Buffer; type: string; }> = {};

for (const [ route, file, type ] of [
    [ '/admin', 'index.html', 'text/html; charset=utf-8' ],
    [ '/admin/admin.css', 'admin.css', 'text/css; charset=utf-8' ]
]) {
    ADMIN_FILES[route] = { body: readFileSync(new URL(`./admin/${file}`, import.meta.url)), type };
}

// The page's script is TypeScript, like the screen's; browsers get it as JavaScript, with its types stripped once, here.
ADMIN_FILES['/admin/admin.js'] = {
    body: Buffer.from(stripTypeScriptTypes(readFileSync(new URL('./admin/admin.ts', import.meta.url), 'utf8'))),
    type: 'text/javascript; charset=utf-8'
};

/** The kinds of audit entries the History tab lists: the changes administrators and the command line make. */
const HISTORY_KINDS: IAuditEntry['kind'][] = [ 'account' ];

/** How many entries the History tab reads, newest first. */
const HISTORY_LIMIT = 500;

/** How many entries are read to find each account's last change and its own history. */
const ACCOUNT_AUDIT_LIMIT = 5000;

/** What a staff id may look like: letters, digits, dots, dashes and underscores, up to 64. */
const STAFF_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/** The store's part the admin API uses. */
type AdminStore = Pick<IStore, 'addAudit' | 'addCoordinatorAccount' | 'audit' | 'coordinatorAccount' | 'coordinatorAccounts'
    | 'removeCoordinatorAccount' | 'setCoordinatorAdministrator'>;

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
 * Reads what History shows of an audit entry.
 *
 * @param {IAuditEntry} entry - The entry.
 * @returns {Object}
 */
function historyEntry(entry: IAuditEntry) {
    return {
        action: entry.action,
        after: entry.after ?? null,
        at: entry.at.toISOString(),
        before: entry.before ?? null,
        target: entry.target,
        who: entry.issuer
    };
}

/**
 * Creates the handler of the requests under `/admin`.
 *
 * @param {Object} options - Options.
 * @param {Object} options.sso - How coordinators sign in through AuthMedPSU: the accounts and the session key. Without
 * it there is no admin page.
 * @param {Function} [options.now] - The clock; tests bring their own.
 * @returns {Function}
 */
export function createAdminRoutes({ now = () => new Date(), sso }: {
    now?: () => Date;
    sso?: { accounts: AdminStore; sessionKey: Buffer | string; };
}) {
    /**
     * Tells whether an account is the only administrator.
     *
     * @param {string} staffId - The staff id.
     * @returns {boolean}
     */
    function isLastAdministrator(staffId: string): boolean {
        const administrators = sso?.accounts.coordinatorAccounts().filter(a => a.administrator) ?? [];

        return administrators.length === 1 && administrators[0]?.staffId === staffId;
    }

    /**
     * Handles a request for the admin page or its API.
     *
     * @param {IncomingMessage} req - The request.
     * @param {ServerResponse} res - The response.
     * @param {string|undefined} token - The bearer token, if there is one.
     * @returns {Promise<void>}
     */
    return async function handleAdmin(req: IncomingMessage, res: ServerResponse, token: string | undefined) {
        const { pathname } = new URL(req.url ?? '/', 'http://localhost');

        if (!sso) {
            throw new HttpError(404, 'not found');
        }

        const file = req.method === 'GET' ? ADMIN_FILES[pathname] : undefined;

        if (file) {
            res.writeHead(200, {
                'cache-control': 'no-store',
                'content-security-policy': 'default-src \'self\'; frame-ancestors \'none\'',
                'content-type': file.type
            });
            res.end(file.body);

            return;
        }
        if (!pathname.startsWith('/admin/api/')) {
            throw new HttpError(404, 'not found');
        }
        if (!token) {
            res.setHeader('www-authenticate', 'Bearer');
            throw new HttpError(401, 'sign in with an administrator\'s session');
        }

        // Not a session token: the hospital issuer's, or nothing of ours. Neither administers.
        if (!isSessionToken(token)) {
            send(res, 403, { error: 'not_an_administrator' });

            return;
        }

        let administrator;

        try {
            const session = verifySession(token, sso.sessionKey);
            const account = sso.accounts.coordinatorAccount(session.id);

            // Asked at every request: taking the flag, or the account, away shuts the session out at once.
            if (!account?.administrator) {
                send(res, 403, { error: 'not_an_administrator' });

                return;
            }
            administrator = { id: session.id, name: session.name ?? account.name };
        } catch (error) {
            if (error instanceof SignInError) {
                send(res, 403, { error: error.code });

                return;
            }
            throw error;
        }

        const route = pathname.slice('/admin/api'.length);

        if (route === '/me' && req.method === 'GET') {
            send(res, 200, { id: administrator.id, ...administrator.name ? { name: administrator.name } : {} });

            return;
        }
        if (route === '/history' && req.method === 'GET') {
            send(res, 200, {
                entries: sso.accounts.audit(HISTORY_LIMIT).filter(e => HISTORY_KINDS.includes(e.kind)).map(historyEntry)
            });

            return;
        }

        const accounts = sso.accounts;
        const accountRoute = /^\/accounts\/([^/]+)$/u.exec(route);
        const target = accountRoute ? decodeURIComponent(accountRoute[1] ?? '') : '';

        if (route === '/accounts' && req.method === 'GET') {
            const entries = accounts.audit(ACCOUNT_AUDIT_LIMIT).filter(e => e.kind === 'account');
            const lastChange = new Map<string, ReturnType<typeof historyEntry>>();

            for (const entry of entries) {
                if (entry.target && !lastChange.has(entry.target)) {
                    lastChange.set(entry.target, historyEntry(entry));
                }
            }
            send(res, 200, { accounts: accounts.coordinatorAccounts().map(a => accountBody(a, lastChange.get(a.staffId))) });

            return;
        }
        if (route === '/accounts' && req.method === 'POST') {
            const body = await readJson(req) as { administrator?: unknown; name?: unknown; staffId?: unknown; } | null;
            const staffId = typeof body?.staffId === 'string' ? body.staffId.trim() : '';
            const name = typeof body?.name === 'string' ? body.name.trim() : '';

            if (!STAFF_ID.test(staffId)) {
                send(res, 400, { error: 'malformed_staff_id' });

                return;
            }
            if (body?.administrator !== undefined && typeof body.administrator !== 'boolean') {
                throw new HttpError(400, 'administrator must be true or false');
            }

            const at = now();

            if (!accounts.addCoordinatorAccount({ addedAt: at, ...name ? { name } : {}, staffId })) {
                send(res, 409, { error: 'account_exists' });

                return;
            }
            accounts.addAudit(accountEntry({
                action: 'add',
                after: { administrator: false, ...name ? { name } : {} },
                at,
                before: null,
                issuer: administrator.id,
                target: staffId
            }));
            if (body?.administrator === true) {
                accounts.setCoordinatorAdministrator(staffId, true);
                accounts.addAudit(accountEntry({
                    action: 'admin',
                    after: { administrator: true, ...name ? { name } : {} },
                    at,
                    before: { administrator: false, ...name ? { name } : {} },
                    issuer: administrator.id,
                    target: staffId
                }));
            }
            send(res, 201, accountDetail(accounts, staffId));

            return;
        }
        if (accountRoute && req.method === 'GET') {
            const detail = accountDetail(accounts, target);

            if (!detail) {
                throw new HttpError(404, 'unknown account');
            }
            send(res, 200, { ...detail, lastAdministrator: isLastAdministrator(target) });

            return;
        }
        if (accountRoute && req.method === 'PATCH') {
            const body = await readJson(req) as { administrator?: unknown; } | null;
            const before = accounts.coordinatorAccount(target);

            if (typeof body?.administrator !== 'boolean') {
                throw new HttpError(400, 'administrator must be true or false');
            }
            if (!before) {
                throw new HttpError(404, 'unknown account');
            }
            if (Boolean(before.administrator) !== body.administrator) {
                if (!body.administrator && isLastAdministrator(target)) {
                    send(res, 409, { error: 'last_administrator' });

                    return;
                }
                accounts.setCoordinatorAdministrator(target, body.administrator);
                accounts.addAudit(accountEntry({
                    action: body.administrator ? 'admin' : 'unadmin',
                    after: { ...snapshot(before), administrator: body.administrator },
                    at: now(),
                    before: snapshot(before),
                    issuer: administrator.id,
                    target
                }));
            }
            send(res, 200, { ...accountDetail(accounts, target), lastAdministrator: isLastAdministrator(target) });

            return;
        }
        if (accountRoute && req.method === 'DELETE') {
            const before = accounts.coordinatorAccount(target);

            if (!before) {
                throw new HttpError(404, 'unknown account');
            }
            if (isLastAdministrator(target)) {
                send(res, 409, { error: 'last_administrator' });

                return;
            }
            accounts.removeCoordinatorAccount(target);
            accounts.addAudit(accountEntry({
                action: 'remove',
                after: null,
                at: now(),
                before: snapshot(before),
                issuer: administrator.id,
                target
            }));
            res.writeHead(204, { 'cache-control': 'no-store' });
            res.end();

            return;
        }
        throw new HttpError(404, 'not found');
    };
}

/**
 * Reads what the Accounts tab shows of an account.
 *
 * @param {ICoordinatorAccount} account - The account.
 * @param {Object|undefined} lastChange - Its last change in the audit log.
 * @returns {Object}
 */
function accountBody(account: ICoordinatorAccount, lastChange?: ReturnType<typeof historyEntry>) {
    return {
        addedAt: account.addedAt.toISOString(),
        administrator: Boolean(account.administrator),
        lastChange: lastChange ? { action: lastChange.action, at: lastChange.at, who: lastChange.who } : null,
        name: account.name ?? null,
        // Roles land with their own ticket: until then an account holds none.
        roles: [] as string[],
        signedInAt: account.signedInAt?.toISOString() ?? null,
        staffId: account.staffId
    };
}

/**
 * Reads an account with its own history, newest first.
 *
 * @param {AdminStore} store - The store.
 * @param {string} staffId - The staff id.
 * @returns {Object|undefined} Nothing when it has no account.
 */
function accountDetail(store: AdminStore, staffId: string) {
    const account = store.coordinatorAccount(staffId);

    if (!account) {
        return undefined;
    }

    const history = store.audit(ACCOUNT_AUDIT_LIMIT).filter(e => e.kind === 'account' && e.target === staffId)
        .map(historyEntry);

    return { ...accountBody(account, history[0]), history };
}
