/**
 * The admin page at `/admin`, and the API behind it under `/admin/api/` (ADR 0030). The page and its files are only a
 * frame, public like the screen's; the API opens to a session token of an administrator and to nothing else, the
 * hospital issuer's token included: administering is not something a system's token may do. Every request asks the
 * database whether the account is still an administrator, so taking the flag away refuses the next request.
 */
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';

import type { IAuditEntry } from './audit.ts';
import { HttpError, send } from './http.ts';
import { SignInError } from './screenAuth.ts';
import { isSessionToken, verifySession } from './screenSession.ts';
import type { IStore } from './store.ts';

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
 * @returns {Function}
 */
export function createAdminRoutes({ sso }: {
    sso?: { accounts: Pick<IStore, 'audit' | 'coordinatorAccount'>; sessionKey: Buffer | string; };
}) {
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
        throw new HttpError(404, 'not found');
    };
}
