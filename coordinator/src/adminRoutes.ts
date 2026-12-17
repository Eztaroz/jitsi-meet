/**
 * The admin page at `/admin`, and the API behind it under `/admin/api/` (ADR 0030). The page and its files are only a
 * frame, public like the screen's; the API opens to a session token of an administrator and to nothing else, the
 * hospital issuer's token included: administering is not something a system's token may do. Every request asks the
 * database whether the account is still an administrator, so taking the flag away refuses the next request.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';

import { type IAccountSnapshot, type IAuditEntry, type IRoleSnapshot, accountEntry, roleChangeEntry } from './audit.ts';
import { HttpError, readJson, safeDecode, send } from './http.ts';
import { log } from './log.ts';
import { allStages } from './pathways.ts';
import type { ICoordinatorRole, IRoleScope } from './roles.ts';
import type { ILayout } from './rooms.ts';
import type { IEncounter } from './rules.ts';
import { SignInError } from './screenAuth.ts';
import { isSessionToken, verifySession } from './screenSession.ts';
import type { CoordinatorService } from './coordinatorService.ts';
import { type ILayoutUsage, parseDraft, planSave } from './layoutSave.ts';
import { type IStoredLayout, layoutOfStored } from './layoutStorage.ts';
import type { ICoordinatorAccount, IStore } from './store.ts';

/** How large a draft of the layout may be, in bytes. */
const MAX_LAYOUT_BYTES = 2 * 1024 * 1024;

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
const HISTORY_KINDS: IAuditEntry['kind'][] = [ 'account', 'layout', 'role_change' ];

/** How many entries the History tab reads, newest first. */
const HISTORY_LIMIT = 500;

/** How many entries are read to find each account's last change and its own history. */
const ACCOUNT_AUDIT_LIMIT = 5000;

/** What a staff id may look like: letters, digits, dots, dashes and underscores, up to 64. */
const STAFF_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/** The store's part the admin API uses. */
type AdminStore = Pick<IStore, 'addAudit' | 'addCoordinatorAccount' | 'addCoordinatorRole' | 'audit' | 'coordinatorAccount'
    | 'coordinatorAccounts' | 'coordinatorRole' | 'coordinatorRoles' | 'grantRole' | 'removeCoordinatorAccount'
    | 'removeCoordinatorRole' | 'revokeRole' | 'roleHolders' | 'rolesOf' | 'setCoordinatorAdministrator' | 'updateCoordinatorRole'
    | 'layout' | 'saveLayout'>;

/** The service's part the layout routes use: what is in use, and the layout it holds. */
export type AdminService = Pick<CoordinatorService, 'layout' | 'playingVideos' | 'replaceLayout' | 'rooms' | 'state'>;

/**
 * What the Layout tab draws on its lanes and in its stage catalog besides the layout: how many open encounters are in
 * each stage of each pathway of each center, and the stages the coordinator roles name.
 *
 * @param {ICoordinatorRole[]} roles - The roles.
 * @param {IEncounter[]} encounters - The encounters the service holds.
 * @param {ILayout} layout - The layout the service holds.
 * @returns {Object}
 */
function usageBody(roles: readonly ICoordinatorRole[], encounters: readonly IEncounter[], layout: ILayout) {
    const counts = new Map<string, { center: string; count: number; pathway: string; stage: string; }>();
    const firstCenter = layout.centers[0]?.id ?? '';

    for (const e of encounters.filter(x => x.stage !== 'done')) {
        const center = e.center ?? firstCenter;
        const key = `${center}\n${e.pathway}\n${e.stage}`;
        const found = counts.get(key);

        if (found) {
            found.count++;
        } else {
            counts.set(key, { center, count: 1, pathway: e.pathway, stage: e.stage });
        }
    }

    return {
        encounters: [ ...counts.values() ],
        roles: roles.map(r => ({ id: r.id, name: r.name, stages: [ ...new Set([ ...r.viewing.stages, ...r.acting.stages ]) ] }))
    };
}

/**
 * Reads the layout the database holds the way the Layout tab wants it.
 *
 * @param {IStoredLayout} stored - What the database holds.
 * @param {Object} [use] - What is in use now, when the service is there to say.
 * @returns {Object}
 */
function layoutBody(stored: IStoredLayout, use?: ReturnType<typeof usageBody>) {
    return {
        ...use ? { use } : {},
        layout: layoutOfStored(stored),
        removed: stored.parts.filter(p => p.removed).map(p => ({
            at: p.removed?.at.toISOString(),
            by: p.removed?.by,
            id: p.id,
            kind: p.kind,
            ...p.name === undefined ? {} : { name: p.name },
            ...p.scope ? { scope: p.scope } : {}
        })),
        version: stored.version
    };
}

/**
 * What the audit log keeps of an account.
 *
 * @param {ICoordinatorAccount} account - The account.
 * @returns {IAccountSnapshot}
 */
function snapshot(account: ICoordinatorAccount): IAccountSnapshot {
    return { administrator: Boolean(account.administrator), ...account.name ? { name: account.name } : {} };
}

/** What the layout offers a role: its centers and its stages, each with the name the screen shows. */
function offered(layout: ILayout) {
    return {
        centers: layout.centers.map(c => ({ id: c.id, name: c.name ?? c.id })),
        stages: allStages(layout).map(({ id, name }) => ({ id, name }))
    };
}

/** What the audit log keeps of a role. */
function roleSnapshot(role: ICoordinatorRole, holders: string[]): IRoleSnapshot {
    return { acting: role.acting, holders, name: role.name, viewing: role.viewing };
}

/** Reads a scope out of a request body: lists of ids, each id once. */
function scopeOf(value: unknown, what: string): IRoleScope {
    const scope = value as { centers?: unknown; stages?: unknown; } | null;
    const lists = [ scope?.centers, scope?.stages ];

    if (!lists.every(list => Array.isArray(list) && list.every(id => typeof id === 'string' && id))) {
        throw new HttpError(400, `${what} must name its centers and its stages`);
    }

    return { centers: [ ...new Set(scope?.centers as string[]) ], stages: [ ...new Set(scope?.stages as string[]) ] };
}

/**
 * Reads the roles an account holds as the Accounts tab and its drawer show them.
 *
 * @param {AdminStore} store - The store.
 * @param {string} staffId - The account.
 * @returns {ICoordinatorRole[]}
 */
function rolesHeld(store: AdminStore, staffId: string): ICoordinatorRole[] {
    return store.rolesOf(staffId);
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
        kind: entry.kind,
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
 * @param {Function} [options.layout] - The layout now: the centers and stages a role may name.
 * @param {Function} [options.now] - The clock; tests bring their own.
 * @param {Object} [options.service] - The coordinator service, whose layout the Layout tab edits. Without it there are no
 * layout routes.
 * @returns {Function}
 */
export function createAdminRoutes({ layout = () => ({ centers: [], stages: [] }), now = () => new Date(), service, sso }: {
    layout?: () => ILayout;
    now?: () => Date;
    service?: AdminService;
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

    /** What is in use now, for the Layout tab's lanes and stage catalog. */
    const usedBy = (accounts: AdminStore, running: AdminService) =>
        usageBody(accounts.coordinatorRoles(), running.state.encounters, running.layout);

    /** Saves of the layout, one after the other: each reads the layout it replaces when its turn comes. */
    let saving: Promise<unknown> = Promise.resolve();

    /**
     * Saves a draft of the layout: refused when it was read from an older version, when it breaks a rule, or when it
     * removes a part that is in use; otherwise written, swapped into the running service and audited.
     *
     * @param {AdminStore} accounts - The store.
     * @param {AdminService} running - The service.
     * @param {unknown} body - What was sent.
     * @param {string} issuer - The administrator.
     * @param {ServerResponse} res - The response.
     * @returns {Promise<void>}
     */
    async function saveLayout(accounts: AdminStore, running: AdminService, body: unknown, issuer: string, res: ServerResponse) {
        const asked = body as { layout?: unknown; version?: unknown; } | null;

        if (!Number.isInteger(asked?.version)) {
            throw new HttpError(400, 'version must be the number the layout was read at');
        }

        const draft = parseDraft(asked?.layout);

        if ('reason' in draft) {
            send(res, 400, { error: 'malformed_layout', reason: draft.reason });

            return;
        }

        const stored = accounts.layout();

        if (stored.version !== asked?.version) {
            send(res, 409, { error: 'stale_version', ...layoutBody(stored, usedBy(accounts, running)) });

            return;
        }

        const usage: ILayoutUsage = {
            encounters: running.state.encounters,
            playing: running.playingVideos(),
            roles: accounts.coordinatorRoles(),
            rooms: () => running.rooms()
        };
        let plan;

        try {
            plan = await planSave({ at: now(), draft, issuer, stored, usage });
        } catch {
            send(res, 503, { error: 'rooms_unavailable' });

            return;
        }
        if ('refusals' in plan) {
            send(res, 422, { error: 'layout_refused', refusals: plan.refusals });

            return;
        }
        // The version read above is still the database's: nothing awaits between the check and the write.
        if (accounts.layout().version !== stored.version) {
            send(res, 409, { error: 'stale_version', ...layoutBody(accounts.layout(), usedBy(accounts, running)) });

            return;
        }
        accounts.saveLayout(plan.stored, plan.audit);

        // planSave checked this very layout, so a refusal here is a bug; say so rather than answer as if it were in use.
        const refusal = running.replaceLayout(plan.layout);

        if (refusal) {
            log.error('the saved layout was refused by the running service', { rule: refusal.rule });
            send(res, 500, { error: 'layout_not_applied' });

            return;
        }
        send(res, 200, layoutBody(accounts.layout(), usedBy(accounts, running)));
    }

    /**
     * Reads a role as the Roles tab shows it.
     *
     * @param {ICoordinatorRole} role - The role.
     * @returns {Object}
     */
    function roleBody(role: ICoordinatorRole) {
        const accounts = sso?.accounts;
        const holders = (accounts?.roleHolders(role.id) ?? []).map(staffId => ({
            name: accounts?.coordinatorAccount(staffId)?.name ?? null,
            staffId
        }));

        return { acting: role.acting, holderCount: holders.length, holders, id: role.id, name: role.name, viewing: role.viewing };
    }

    /**
     * Checks a role's name, Viewing, Acting and holders from a request body.
     *
     * @param {AdminStore} store - The store.
     * @param {unknown} raw - The body.
     * @param {ICoordinatorRole|undefined} existing - The role being edited, if it is one.
     * @returns {Object} The role's parts and holders, or the refusal.
     */
    function checkedRole(store: AdminStore, raw: unknown, existing?: ICoordinatorRole):
    { holders: string[]; role: Omit<ICoordinatorRole, 'id'>; } | { refusal: Record<string, unknown>; status: number; } {
        const body = raw as { acting?: unknown; holders?: unknown; name?: unknown; viewing?: unknown; } | null;
        const name = typeof body?.name === 'string' ? body.name.trim() : '';

        if (!name) {
            return { refusal: { error: 'empty_role_name' }, status: 400 };
        }
        if (store.coordinatorRoles().some(r => r.id !== existing?.id && r.name.toLowerCase() === name.toLowerCase())) {
            return { refusal: { error: 'role_name_taken' }, status: 409 };
        }

        const viewing = scopeOf(body?.viewing, 'viewing');
        const acting = scopeOf(body?.acting, 'acting');
        const outside = [ ...acting.centers.filter(c => !viewing.centers.includes(c)),
            ...acting.stages.filter(s => !viewing.stages.includes(s)) ];

        if (outside.length) {
            return { refusal: { error: 'acting_outside_viewing', ids: outside }, status: 400 };
        }

        const known = offered(layout());

        // What the role already names stays allowed, so that a part taken from the layout later does not lock the role.
        for (const [ list, ids, own, error ] of [
            [ known.centers.map(c => c.id), viewing.centers, existing?.viewing.centers, 'unknown_center' ],
            [ known.stages.map(s => s.id), viewing.stages, existing?.viewing.stages, 'unknown_stage' ]
        ] as [string[], string[], string[] | undefined, string][]) {
            const unknown = ids.filter(id => !list.includes(id) && !own?.includes(id));

            if (unknown.length) {
                return { refusal: { error, ids: unknown }, status: 400 };
            }
        }
        if (body?.holders !== undefined && !(Array.isArray(body.holders) && body.holders.every(h => typeof h === 'string'))) {
            throw new HttpError(400, 'holders must be a list of staff ids');
        }

        const holders = [ ...new Set((body?.holders ?? []) as string[]) ].sort();
        const missing = holders.filter(h => !store.coordinatorAccount(h));

        if (missing.length) {
            return { refusal: { error: 'unknown_account', ids: missing }, status: 400 };
        }

        return { holders, role: { acting, name, viewing } };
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
                entries: sso.accounts.audit(HISTORY_LIMIT, HISTORY_KINDS).map(historyEntry)
            });

            return;
        }

        const accounts = sso.accounts;

        if (route === '/layout' && service && req.method === 'GET') {
            send(res, 200, layoutBody(accounts.layout(), usedBy(accounts, service)));

            return;
        }
        if (route === '/layout' && service && req.method === 'PUT') {
            const body = await readJson(req, MAX_LAYOUT_BYTES);
            const turn = saving.then(() => saveLayout(accounts, service, body, administrator.id, res));

            saving = turn.catch(() => undefined);
            await turn;

            return;
        }

        const roleRoute = /^\/roles\/([^/]+)$/u.exec(route);
        const roleTarget = roleRoute ? safeDecode(roleRoute[1]) : '';

        if (route === '/roles' && req.method === 'GET') {
            send(res, 200, { ...offered(layout()), roles: accounts.coordinatorRoles().map(roleBody) });

            return;
        }
        if (route === '/roles' && req.method === 'POST') {
            const checked = checkedRole(accounts, await readJson(req));

            if ('refusal' in checked) {
                send(res, checked.status, checked.refusal);

                return;
            }

            const role: ICoordinatorRole = { ...checked.role, id: `role-${randomUUID().slice(0, 8)}` };

            accounts.addCoordinatorRole(role);
            for (const holder of checked.holders) {
                accounts.grantRole(holder, role.id);
            }
            accounts.addAudit(roleChangeEntry({
                action: 'create',
                after: roleSnapshot(role, checked.holders),
                at: now(),
                before: null,
                issuer: administrator.id,
                target: role.id
            }));
            send(res, 201, roleBody(role));

            return;
        }
        if (roleRoute && req.method === 'GET') {
            const role = accounts.coordinatorRole(roleTarget);

            if (!role) {
                throw new HttpError(404, 'unknown role');
            }
            send(res, 200, roleBody(role));

            return;
        }
        if (roleRoute && req.method === 'PUT') {
            const before = accounts.coordinatorRole(roleTarget);

            if (!before) {
                throw new HttpError(404, 'unknown role');
            }

            const checked = checkedRole(accounts, await readJson(req), before);

            if ('refusal' in checked) {
                send(res, checked.status, checked.refusal);

                return;
            }

            const heldBefore = accounts.roleHolders(before.id);
            const role: ICoordinatorRole = { ...checked.role, id: before.id };

            accounts.updateCoordinatorRole(role);
            for (const holder of checked.holders.filter(h => !heldBefore.includes(h))) {
                accounts.grantRole(holder, role.id);
            }
            for (const holder of heldBefore.filter(h => !checked.holders.includes(h))) {
                accounts.revokeRole(holder, role.id);
            }
            accounts.addAudit(roleChangeEntry({
                action: 'update',
                after: roleSnapshot(role, checked.holders),
                at: now(),
                before: roleSnapshot(before, heldBefore),
                issuer: administrator.id,
                target: role.id
            }));
            send(res, 200, roleBody(role));

            return;
        }
        if (roleRoute && req.method === 'DELETE') {
            const before = accounts.coordinatorRole(roleTarget);

            if (!before) {
                throw new HttpError(404, 'unknown role');
            }

            // Deleting a role still held is allowed: its holders' sessions in it are sent to the picker at their next request.
            const heldBefore = accounts.roleHolders(before.id);

            accounts.removeCoordinatorRole(before.id);
            accounts.addAudit(roleChangeEntry({
                action: 'delete',
                after: null,
                at: now(),
                before: roleSnapshot(before, heldBefore),
                issuer: administrator.id,
                target: before.id
            }));
            res.writeHead(204, { 'cache-control': 'no-store' });
            res.end();

            return;
        }

        const heldRoute = /^\/accounts\/([^/]+)\/roles\/([^/]+)$/u.exec(route);

        if (heldRoute && (req.method === 'PUT' || req.method === 'DELETE')) {
            const staffId = safeDecode(heldRoute[1]);
            const roleId = safeDecode(heldRoute[2]);
            const account = accounts.coordinatorAccount(staffId);
            const role = accounts.coordinatorRole(roleId);

            if (!account || !role) {
                throw new HttpError(404, account ? 'unknown role' : 'unknown account');
            }

            const held = rolesHeld(accounts, staffId).map(r => r.name);
            const holds = held.includes(role.name);

            if (holds !== (req.method === 'PUT')) {
                const after = req.method === 'PUT' ? [ ...held, role.name ].sort() : held.filter(n => n !== role.name);

                if (req.method === 'PUT') {
                    accounts.grantRole(staffId, roleId);
                } else {
                    accounts.revokeRole(staffId, roleId);
                }
                accounts.addAudit(accountEntry({
                    action: req.method === 'PUT' ? 'grant' : 'revoke',
                    after: { ...snapshot(account), roles: after },
                    at: now(),
                    before: { ...snapshot(account), roles: held },
                    issuer: administrator.id,
                    target: staffId
                }));
            }
            send(res, 200, { ...accountDetail(accounts, staffId), lastAdministrator: isLastAdministrator(staffId) });

            return;
        }

        const accountRoute = /^\/accounts\/([^/]+)$/u.exec(route);
        const target = accountRoute ? safeDecode(accountRoute[1]) : '';

        if (route === '/accounts' && req.method === 'GET') {
            const entries = accounts.audit(ACCOUNT_AUDIT_LIMIT, [ 'account' ]);
            const lastChange = new Map<string, ReturnType<typeof historyEntry>>();

            for (const entry of entries) {
                if (entry.target && !lastChange.has(entry.target)) {
                    lastChange.set(entry.target, historyEntry(entry));
                }
            }
            send(res, 200, { accounts: accounts.coordinatorAccounts().map(a => accountBody(a, accounts.rolesOf(a.staffId), lastChange.get(a.staffId))) });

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
 * @param {ICoordinatorRole[]} roles - The roles it holds.
 * @param {Object|undefined} lastChange - Its last change in the audit log.
 * @returns {Object}
 */
function accountBody(account: ICoordinatorAccount, roles: ICoordinatorRole[], lastChange?: ReturnType<typeof historyEntry>) {
    return {
        addedAt: account.addedAt.toISOString(),
        administrator: Boolean(account.administrator),
        lastChange: lastChange ? { action: lastChange.action, at: lastChange.at, who: lastChange.who } : null,
        name: account.name ?? null,
        roles: roles.map(r => ({ acting: r.acting, id: r.id, name: r.name, viewing: r.viewing })),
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

    const history = store.audit(ACCOUNT_AUDIT_LIMIT, [ 'account' ]).filter(e => e.target === staffId)
        .map(historyEntry);

    return { ...accountBody(account, store.rolesOf(staffId), history[0]), history };
}
