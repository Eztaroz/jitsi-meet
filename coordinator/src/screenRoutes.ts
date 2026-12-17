/**
 * The coordinator's screen: the page and its files, and the API behind it, which a coordinator's token opens.
 */
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';

import { actingRefusal } from './actingGuard.ts';
import { inRole } from './actingRole.ts';
import { AuthMedPsuError, type IAuthMedPsuConfig, authorizeUrl, newPkce, signedInUser } from './authMedPsu.ts';
import type { CoordinatorService } from './coordinatorService.ts';
import { encounterBody } from './encounterBody.ts';
import { HttpError, readJson, safeDecode, send } from './http.ts';
import { log } from './log.ts';
import { DatabaseError } from './mariadbClient.ts';
import { ProsodyUnavailableError } from './prosody.ts';
import { describeSent } from './questionnaires.ts';
import { type IRoom, sameRoom } from './rooms.ts';
import { type ICoordinator, type ICoordinatorAuth, SignInError, verifyCoordinator } from './screenAuth.ts';
import { roleEntry } from './audit.ts';
import { coveredEntries, coveredIds, seenAppointment, seenRooms, seenTeams } from './screenView.ts';
import { isSessionToken, signSession, verifySession } from './screenSession.ts';
import type { IStore } from './store.ts';
import { type ITelemedState, telemedFigures } from './telemed.ts';
import { todayFigures } from './today.ts';
import { Viewing } from './viewing.ts';

/** The files of the coordinator screen, read once. */
const SCREEN_FILES: Record<string, { body: Buffer; type: string; }> = {};

for (const [ route, file, type ] of [
    [ '/screen', 'index.html', 'text/html; charset=utf-8' ],
    [ '/screen/screen.css', 'screen.css', 'text/css; charset=utf-8' ],

    // The typeface, subset to Thai and Latin; its licence is fonts/OFL.txt.
    ...[ 'Regular', 'Medium', 'SemiBold', 'Bold' ].map(weight =>
        [ `/screen/fonts/Niramit-${weight}.woff2`, `fonts/Niramit-${weight}.woff2`, 'font/woff2' ])
]) {
    SCREEN_FILES[route] = { body: readFileSync(new URL(`./screen/${file}`, import.meta.url)), type };
}

// The screen's script is TypeScript; browsers get it as JavaScript, with its types stripped once, here.
SCREEN_FILES['/screen/screen.js'] = {
    body: Buffer.from(stripTypeScriptTypes(readFileSync(new URL('./screen/screen.ts', import.meta.url), 'utf8'))),
    type: 'text/javascript; charset=utf-8'
};

/**
 * Returns what the screen shows of NHSO authentication (ADR 0020). With no NHSO API to ask, "cannot be checked" would be
 * on every patient and say nothing, so the screen gets only the statuses of a declared bypass day. The hospital system's
 * API still reports every status.
 *
 * @param {CoordinatorService} service - The coordinator service.
 * @param {Set<string>} covered - The ids of the encounters the role covers: nothing is said of the others.
 * @returns {Object}
 */
function screenNhso(service: CoordinatorService, covered: ReadonlySet<string>) {
    const checked = service.checksNhso();
    const statuses = Object.entries(service.nhsoStatuses())
        .filter(([ id ]) => covered.has(id))
        .filter(([ , status ]) => checked || status === 'bypassed');

    return { bypass: service.bypassToday() ?? null, checked, statuses: Object.fromEntries(statuses) };
}

/**
 * Adds to a queue entry what the screen shows of its encounter. The hospital system's queues do not carry it.
 *
 * @param {CoordinatorService} service - The coordinator service.
 * @param {Object} entry - An entry of a stage's queue, or of one of examination's queues.
 * @returns {Object}
 */
function screenEntry<T extends { encounterId: string; }>(service: CoordinatorService, entry: T) {
    const encounter = service.state.encounters.find(e => e.id === entry.encounterId);

    return {
        ...entry,
        appointmentTime: encounter?.appointmentTime,
        center: encounter?.center,
        clinic: encounter?.clinic,
        doctor: encounter?.doctor,
        history: encounter?.history,
        hn: encounter?.hn,
        pathway: encounter?.pathway,

        // Where the encounter can go: its next stage is not the next column when its pathway skips one.
        pathwayStages: service.pathwayStages(encounter?.pathway ?? ''),
        startedAt: encounter?.startedAt
    };
}

/**
 * Adds to a room how long its patient has waited in it in no queue, when one does. The hospital system's rooms do not
 * carry it.
 *
 * @param {CoordinatorService} service - The coordinator service.
 * @param {Object} room - A room, from the service's `rooms()`.
 * @returns {Object}
 */
function screenRoom<T extends { name: string; }>(service: CoordinatorService, room: T) {
    return { ...room, unqueuedSeconds: service.unqueuedSeconds(room.name) };
}

/**
 * Returns what the screen's state says of today's telemed appointments (ADR 0026): each clinic's figures and how fresh
 * they are. The state is asked for every few seconds, so it names no patient. A role sees the clinics of its centers
 * alone (ADR 0030).
 *
 * @param {CoordinatorService} service - The coordinator service.
 * @param {IRoom[]} rooms - The rooms now.
 * @param {Viewing} view - What the role sees.
 * @returns {Object|undefined} Nothing when the appointments are not read.
 */
function screenTelemed(service: CoordinatorService, rooms: IRoom[], view: Viewing) {
    const today = service.telemedToday(rooms);

    return today && {
        clinics: telemedFigures(today.appointments.filter(a => view.seesClinic(a.clinic)),
            service.clinics().filter(c => view.seesClinic(c.id))),
        failed: today.failed,
        readAt: today.readAt
    };
}

/** What the list gives of each telemed appointment, which names a patient: nothing else of it is sent. */
const LISTED_FIELDS = [
    'card', 'clinic', 'doctorCode', 'doneCard', 'hn', 'lateMinutes', 'name', 'stage', 'status', 'time'
] as const satisfies readonly (keyof ITelemedState)[];

/**
 * Returns the list the screen's popup shows of today's telemed appointments (ADR 0026), each with whose it is. The
 * screen asks for it only while the popup is open.
 *
 * @param {CoordinatorService} service - The coordinator service.
 * @param {IRoom[]} rooms - The rooms now.
 * @param {Viewing} view - What the role sees: the appointments of its centers alone.
 * @param {string} [clinic] - The clinic followed; every clinic without it.
 * @returns {Object|undefined} Nothing when the appointments are not read.
 */
function screenTelemedList(service: CoordinatorService, rooms: IRoom[], view: Viewing, clinic?: string) {
    const today = service.telemedToday(rooms);
    const covered = coveredIds(service.state.encounters, view);

    return today && {
        appointments: today.appointments
            .filter(a => view.seesClinic(a.clinic) && (!clinic || a.clinic === clinic))
            .map(a => seenAppointment(a, covered, view.sees(view.centerOf({ clinic: a.clinic }), 'waiting')))
            .map(a => Object.fromEntries(LISTED_FIELDS.map(field => [ field, a[field] ]))),
        // How long, rather than when: the desk's clock may be wrong.
        endsInMs: today.endsAt.getTime() - Date.now(),
        everyMinutes: service.telemedEveryMinutes(),
        failed: today.failed,
        readAt: today.readAt
    };
}

/** What the screen's session tokens are made and checked with, and the accounts and roles they are checked against. */
export interface IScreenSessions {

    /** Who may, and in which roles: the coordinator accounts and the roles they hold. */
    accounts: Pick<IStore, 'addAudit' | 'addCoordinatorAccount' | 'addCoordinatorRole' | 'audit' | 'coordinatorAccount'
        | 'coordinatorAccounts' | 'coordinatorRole' | 'coordinatorRoles' | 'grantRole' | 'noteCoordinatorSignIn'
        | 'removeCoordinatorAccount' | 'removeCoordinatorRole' | 'revokeRole' | 'roleHeldBy' | 'roleHolders' | 'rolesOf'
        | 'setCoordinatorAdministrator' | 'updateCoordinatorRole'
        | 'layout' | 'saveLayout'>;
    sessionKey: Buffer | string;
    sessionTtlMs: number;
}

/** How coordinators sign in through AuthMedPSU (ADR 0022). */
export interface IScreenSso extends IScreenSessions {
    authMedPsu: IAuthMedPsuConfig;

    /** The fetch AuthMedPSU is asked with; tests bring their own. */
    fetch?: typeof fetch;
}

/** The cookie that holds the PKCE verifier while the coordinator is at AuthMedPSU's login page. */
const VERIFIER_COOKIE = 'coordinator_sso_verifier';

/** How long the coordinator has to sign in at AuthMedPSU. */
const VERIFIER_MAX_AGE_SECONDS = 600;

/**
 * Where the callback sends the browser back to: the screen, by a URL relative to `/screen/sso/callback`, so that it
 * stays under the web server's prefix (ADR 0008).
 */
const BACK_TO_SCREEN = '../../screen';

/**
 * Reads a cookie of a request.
 *
 * @param {IncomingMessage} req - The request.
 * @param {string} name - The cookie's name.
 * @returns {string|undefined}
 */
function cookie(req: IncomingMessage, name: string): string | undefined {
    for (const pair of (req.headers.cookie ?? '').split(';')) {
        const at = pair.indexOf('=');

        if (at > 0 && pair.slice(0, at).trim() === name) {
            return pair.slice(at + 1).trim() || undefined;
        }
    }

    return undefined;
}

/**
 * The verifier cookie, set or cleared. Its path is the callback's, as the browser sees it, so that it is sent there and
 * nowhere else; `Lax`, because the browser comes back from AuthMedPSU's site by a top-level GET.
 *
 * @param {IAuthMedPsuConfig} config - The provider and the client: the redirect URI says the path and the scheme.
 * @param {string} value - The verifier; empty clears it.
 * @returns {string}
 */
function verifierCookie(config: IAuthMedPsuConfig, value: string): string {
    const uri = new URL(config.redirectUri);

    return [
        `${VERIFIER_COOKIE}=${value}`,
        `Path=${uri.pathname}`,
        `Max-Age=${value ? VERIFIER_MAX_AGE_SECONDS : 0}`,
        'HttpOnly',
        'SameSite=Lax',
        ...uri.protocol === 'https:' ? [ 'Secure' ] : []
    ].join('; ');
}

/**
 * Sends the browser on, with nothing cached and no address of ours given away as the referrer.
 *
 * @param {ServerResponse} res - The response.
 * @param {string} location - Where.
 * @param {string} setCookie - The cookie to set or clear.
 * @returns {void}
 */
function redirect(res: ServerResponse, location: string, setCookie: string) {
    res.writeHead(302, {
        'cache-control': 'no-store',
        location,
        'referrer-policy': 'no-referrer',
        'set-cookie': setCookie
    });
    res.end();
}

/**
 * Handles AuthMedPSU's coming back with a code: trades it for who signed in, and sends the coordinator to the screen
 * with a session token in the address's fragment, or with why not.
 *
 * @param {IncomingMessage} req - The request.
 * @param {ServerResponse} res - The response.
 * @param {IScreenSso} sso - How coordinators sign in through AuthMedPSU.
 * @returns {Promise<void>}
 */
async function ssoCallback(req: IncomingMessage, res: ServerResponse, sso: IScreenSso) {
    const searchParams = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const clear = verifierCookie(sso.authMedPsu, '');
    const refuse = (reason: string) => redirect(res, `${BACK_TO_SCREEN}#sso_error=${reason}`, clear);
    const code = searchParams.get('code');
    const verifier = cookie(req, VERIFIER_COOKIE);

    // The coordinator cancelled at AuthMedPSU (`?error=access_denied`), or opened the callback by hand.
    if (!code) {
        refuse('cancelled');

        return;
    }

    // Too long at the login page, or the code is of another browser's sign-in: without the verifier it cannot be traded.
    if (!verifier) {
        refuse('sign_in_expired');

        return;
    }

    let user;

    try {
        user = await signedInUser(sso.authMedPsu, code, verifier, sso.fetch);
    } catch (error) {
        if (!(error instanceof AuthMedPsuError)) {
            throw error;
        }

        // Only the status: AuthMedPSU's body may hold internal details.
        log.warn('AuthMedPSU sign-in failed', { reason: error.message, status: error.status });
        refuse('sso_failed');

        return;
    }
    if (!user.id) {
        refuse('no_identity');

        return;
    }

    let account;

    try {
        account = sso.accounts.coordinatorAccount(user.id);
        if (account) {
            sso.accounts.noteCoordinatorSignIn(user.id, user.name, new Date());
        }
    } catch (error) {
        if (!(error instanceof DatabaseError)) {
            throw error;
        }
        refuse('database');

        return;
    }
    if (!account) {
        log.info('AuthMedPSU sign-in refused: no coordinator account', { staffId: user.id });
        refuse('not_a_coordinator');

        return;
    }
    log.info('coordinator signed in through AuthMedPSU', { staffId: user.id });

    const token = signSession({ id: user.id, name: user.name ?? account.name }, sso.sessionKey, sso.sessionTtlMs);

    // The fragment never reaches a server, and the screen takes it out of the address at once.
    redirect(res, `${BACK_TO_SCREEN}#jwt=${token}`, clear);
}

/**
 * Creates the handler of the requests under `/screen`.
 *
 * @param {Object} options - Options.
 * @param {Function} options.act - Handles the requests that act; shared with the hospital system's routes.
 * @param {CoordinatorService} options.service - The coordinator service.
 * @param {ICoordinatorAuth} options.screen - How coordinators sign in with the hospital issuer's token.
 * @param {IScreenSso} options.sso - How coordinators sign in through AuthMedPSU. Without either there is no screen.
 * @param {IScreenSessions} [options.sessions] - How session tokens are made and checked; the AuthMedPSU sign-in's own
 * by default. The hospital issuer's token needs them too: it is traded for a session in a role (ADR 0031).
 * @returns {Function}
 */
export function createScreenRoutes({ act, screen, service, sessions: given, sso }: {
    act: (req: IncomingMessage, res: ServerResponse, pathname: string, issuer: string) => Promise<boolean>;
    screen?: ICoordinatorAuth;
    service: CoordinatorService;
    sessions?: IScreenSessions;
    sso?: IScreenSso;
}) {
    const sessions = given ?? sso;

    /**
     * Checks a bearer token: the screen's own session token, or the hospital issuer's. Which one it was is told by
     * `viaIssuer`: that one only proves who someone is, and is traded for a session in a role (ADR 0031).
     *
     * @param {string} token - The token.
     * @returns {Promise<Object>}
     * @throws {SignInError} When it does not sign a coordinator in.
     */
    async function coordinatorOf(token: string): Promise<ICoordinator & { role?: string; viaIssuer: boolean; }> {
        if (sessions && isSessionToken(token)) {
            const session = verifySession(token, sessions.sessionKey);

            // Asked at every request, so that removing an account shuts its sessions out at once.
            const account = sessions.accounts.coordinatorAccount(session.id);

            if (!account) {
                throw new SignInError('not_a_coordinator');
            }

            return {
                ...account.administrator ? { administrator: true } : {},
                expiresAt: session.exp,
                id: session.id,
                name: session.name ?? account.name,
                ...session.role ? { role: session.role } : {},
                viaIssuer: false
            };
        }
        if (!screen) {
            throw new SignInError('unsupported_algorithm');
        }

        return { ...await verifyCoordinator(token, screen), viaIssuer: true };
    }

    /**
     * Handles a request for the coordinator screen. The page and its files are public: they are a form to sign in.
     * What the page shows comes from the screen's own API, which only a coordinator's token opens; the shared bearer
     * secret does not.
     *
     * @param {IncomingMessage} req - The request.
     * @param {ServerResponse} res - The response.
     * @param {string|undefined} token - The bearer token, if there is one.
     * @returns {Promise<void>}
     */
    return async function handleScreen(req: IncomingMessage, res: ServerResponse, token: string | undefined) {
        const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost');

        if (!screen && !sso) {
            throw new HttpError(404, 'not found');
        }

        const file = req.method === 'GET' ? SCREEN_FILES[pathname] : undefined;

        if (file) {
            res.writeHead(200, {
                'cache-control': 'no-store',
                'content-security-policy': 'default-src \'self\'; frame-ancestors \'none\'',
                'content-type': file.type
            });
            res.end(file.body);

            return;
        }

        // Which ways to sign in the page offers.
        if (pathname === '/screen/sign-in' && req.method === 'GET') {
            send(res, 200, { sso: Boolean(sso), token: Boolean(screen) });

            return;
        }
        if (pathname === '/screen/sso' && req.method === 'GET' && sso) {
            const { challenge, verifier } = newPkce();

            redirect(res, authorizeUrl(sso.authMedPsu, challenge), verifierCookie(sso.authMedPsu, verifier));

            return;
        }
        if (pathname === '/screen/sso/callback' && req.method === 'GET' && sso) {
            await ssoCallback(req, res, sso);

            return;
        }
        if (!pathname.startsWith('/screen/api/')) {
            throw new HttpError(404, 'not found');
        }
        if (!token) {
            res.setHeader('www-authenticate', 'Bearer');
            throw new HttpError(401, 'sign in with a coordinator token');
        }

        let coordinator;

        try {
            coordinator = await coordinatorOf(token);
        } catch (error) {
            if (error instanceof SignInError) {
                send(res, 403, { error: error.code });

                return;
            }
            throw error;
        }

        try {
            const route = pathname.slice('/screen/api'.length);

            if ((route === '/roles' && req.method === 'GET') || (route === '/role' && req.method === 'POST')) {
                // The hospital issuer's token names a coordinator account, or it does not sign in (ADR 0031).
                if (!sessions?.accounts.coordinatorAccount(coordinator.id)) {
                    log.info('role refused: no coordinator account', { code: 'not_a_coordinator', route, staffId: coordinator.id });
                    send(res, 403, { error: 'not_a_coordinator' });

                    return;
                }
            }
            if (route === '/roles' && req.method === 'GET' && sessions) {
                send(res, 200, {
                    // Administering is for AuthMedPSU's sessions alone: the issuer's token is not one (ADR 0030).
                    administrator: Boolean(coordinator.administrator),
                    roles: sessions.accounts.rolesOf(coordinator.id)
                });

                return;
            }
            if (route === '/role' && req.method === 'POST' && sessions) {
                const body = await readJson(req) as { role?: unknown; } | null;

                if (typeof body?.role !== 'string' || !body.role) {
                    throw new HttpError(400, 'role must be a role\'s id');
                }

                const held = sessions.accounts.roleHeldBy(coordinator.id, body.role);

                if (!held) {
                    log.warn('role refused', { code: 'role_withdrawn', route: '/role', staffId: coordinator.id });
                    send(res, 403, { error: 'role_withdrawn' });

                    return;
                }

                const now = new Date();

                // Switching keeps the first token's exp: it never lengthens the session (ADR 0031).
                const expiresAt = coordinator.expiresAt ?? Math.floor(now.getTime() / 1000) + Math.floor(sessions.sessionTtlMs / 1000);

                if (coordinator.role !== held.id) {
                    sessions.accounts.addAudit(roleEntry({ at: now, issuer: coordinator.id, previousRole: coordinator.role, role: held.id }));
                }
                send(res, 200, {
                    role: held,
                    token: signSession({ id: coordinator.id, name: coordinator.name, role: held.id }, sessions.sessionKey,
                        sessions.sessionTtlMs, now, expiresAt)
                });

                return;
            }

            // Every other route is for a token that names a role the account still holds (ADR 0030).
            if (coordinator.viaIssuer || !coordinator.role) {
                log.warn('role refused', { code: 'no_role_chosen', route, staffId: coordinator.id });
                send(res, 403, { error: 'no_role_chosen' });

                return;
            }

            const role = sessions?.accounts.roleHeldBy(coordinator.id, coordinator.role);

            if (!role) {
                log.warn('role refused', { code: 'role_withdrawn', role: coordinator.role, route, staffId: coordinator.id });
                send(res, 403, { error: 'role_withdrawn' });

                return;
            }

            const who: ICoordinator = {
                ...coordinator.administrator ? { administrator: true } : {},
                id: coordinator.id,
                name: coordinator.name
            };

            const view = new Viewing(role, service.layout);

            await inRole(role.id, async () => {
                // An encounter beyond Viewing is missing, whatever else is wrong with the request (ADR 0030).
                const named = /^\/encounters\/([^/]+)(?:\/|$)/u.exec(route);

                if (named && req.method !== 'GET') {
                    let encounterId = named[1];

                    try {
                        encounterId = decodeURIComponent(encounterId);
                    } catch {
                        // Not a valid id, so not a covered one.
                    }

                    const found = service.state.encounters.find(e => e.id === encounterId);

                    if (found && !view.covers(found)) {
                        log.warn('access refused', { code: 'unknown_encounter', role: role.id, route, staffId: coordinator.id });
                        send(res, 404, { error: 'unknown_encounter' });

                        return;
                    }
                }
                // Within Viewing but beyond Acting, an action is refused before its own checks (ADR 0030).
                const refusal = await actingRefusal({ method: req.method ?? 'GET', req, role, route, service, view });

                if (refusal?.error === 'unknown_room' || refusal?.error === 'unknown_encounter') {
                    log.warn('access refused', { code: refusal.error, role: role.id, route, staffId: coordinator.id });
                    send(res, 404, { error: refusal.error });

                    return;
                }
                if (refusal) {
                    log.warn('access refused', { code: 'not_acting', role: role.id, route, staffId: coordinator.id });
                    send(res, 403, { ...refusal.missing, error: 'not_acting', role: role.id });

                    return;
                }
                if (route === '/state' && req.method === 'GET') {
                    const rooms = await service.rooms();
                    const covered = coveredIds(service.state.encounters, view);
                    const queues = service.queues(rooms);
                    const examination = service.examinationQueues(rooms);
                    const onScreen = (entries: { encounterId: string; }[]) =>
                        coveredEntries(entries, covered).map(e => screenEntry(service, e));
                    const eachOnScreen = (lists: Record<string, { encounterId: string; }[]>) =>
                        Object.fromEntries(Object.entries(lists).map(([ key, entries ]) => [ key, onScreen(entries) ]));
                    const recent = Date.now() - 2 * 60_000;
                    const appointments = service.telemedToday(rooms)?.appointments ?? [];
                    const seen = seenRooms(rooms, {
                        appointments,
                        centerOfClinic: clinic => view.centerOf({ clinic }),
                        centers: service.centers().map(c => c.id),
                        covered,
                        view
                    });
                    const seenNames = seen.map(r => r.name);
                    const isSeen = (name: string) => seenNames.some(n => sameRoom(n, name));

                    send(res, 200, {
                        centers: service.centers(),
                        // Every clinic, with its center, so that the screen can grey out those beyond Viewing.
                        clinics: service.clinics().map(c => ({ ...c, center: view.centerOf({ clinic: c.id }) })),
                        coordinator: who,
                        done: service.doneToday(rooms).filter(d => covered.has(d.encounterId)),
                        examination: {
                            doctors: eachOnScreen(examination.doctors),
                            unassigned: onScreen(examination.unassigned)
                        },
                        nhso: screenNhso(service, covered),
                        moves: service.state.moves
                            .filter(m => m.startedAt.getTime() >= recent || m.state === 'counting_down')
                            .filter(m => isSeen(m.origin) || isSeen(m.destination))
                            .map(m => ({
                                destination: m.destination,
                                endpointId: m.endpointId,
                                id: m.id,
                                origin: m.origin,
                                reason: m.reason,
                                startedAt: m.startedAt,
                                state: m.state
                            })),
                        questionnaires: {
                            catalogue: service.questionnaireCatalogue().map(({ id, title }) => ({ id, title })),
                            sent: Object.fromEntries(service.state.encounters
                                .filter(e => e.stage !== 'done' && e.questionnaires?.length && covered.has(e.id))
                                .map(e => [ e.id, (e.questionnaires ?? []).map(describeSent) ]))
                        },
                        queues: eachOnScreen(queues),
                        role,
                        rooms: seen.map(room => screenRoom(service, room)),
                        videoCatalogue: service.videoCatalogue().map(({ id, title }) => ({ id, title })),
                        videos: service.playingVideos().filter(v => covered.has(v.encounterId)),
                        stages: service.stages().map(({ id, name }) => ({ id, name })),
                        teams: seenTeams(service.teams(rooms), view, covered),
                        telemed: screenTelemed(service, rooms, view)
                    });

                    return;
                }
                if (route === '/telemed' && req.method === 'GET') {
                    const clinic = searchParams.get('clinic') || undefined;

                    // A clinic of a center beyond Viewing is as missing as an encounter is (ADR 0030).
                    if (clinic && !view.seesClinic(clinic)) {
                        log.warn('access refused', { code: 'unknown_clinic', role: role.id, route, staffId: coordinator.id });
                        throw new HttpError(404, 'not found');
                    }

                    const list = screenTelemedList(service, await service.rooms(), view, clinic);

                    if (!list) {
                        throw new HttpError(404, 'not found');
                    }
                    send(res, 200, list);

                    return;
                }
                if (route === '/today' && req.method === 'GET') {
                    send(res, 200, todayFigures(service.state.encounters, {
                        clinic: searchParams.get('clinic') || undefined,
                        now: new Date(),
                        sees: (encounter, stage) => view.sees(view.centerOf(encounter), stage),
                        seesStage: stage => view.seesStage(stage),
                        stages: service.stages().map(s => s.id),
                        timeZone: service.timeZone
                    }));

                    return;
                }
                // Joining needs the coordinator's name as well as their id, so it is the screen's own, not the hospital
                // system's (ADR 0024).
                const joining = req.method === 'POST' ? /^\/rooms\/([^/]+)\/join$/u.exec(route) : null;

                if (joining) {
                    let room;

                    try {
                        room = decodeURIComponent(joining[1]);
                    } catch {
                        throw new HttpError(400, 'bad room name');
                    }

                    const { refused, token: joinToken } = await service.joinRoom(who, room);

                    send(res, refused ? 409 : 200, refused ? { error: refused } : { token: joinToken });

                    return;
                }
                // Reopening is the screen's own: the hospital system's routes do not have it (ADR 0032).
                const reopening = req.method === 'POST' ? /^\/encounters\/([^/]+)\/reopen$/u.exec(route) : null;

                if (reopening) {
                    const { blocking, encounter, queuePosition, refused } = await service.reopenEncounter(
                        safeDecode(reopening[1]), coordinator.id);

                    if (refused === 'unknown_encounter') {
                        send(res, 404, { error: refused });
                    } else if (refused === 'hn_has_open_encounter' && blocking) {
                        // The one exception to "nothing beyond Viewing": the clinic and stage of the open encounter
                        // are said, and its id only when the role covers it (ADR 0032).
                        send(res, 409, {
                            clinic: blocking.clinic,
                            ...view.covers(blocking) ? { encounterId: blocking.id } : {},
                            error: refused,
                            stage: blocking.stage
                        });
                    } else if (refused) {
                        send(res, 409, { error: refused });
                    } else {
                        send(res, 200, { ...encounterBody(service, encounter?.id as string), queuePosition });
                    }

                    return;
                }
                if (!await act(req, res, route, coordinator.id)) {
                    throw new HttpError(404, 'not found');
                }
            });
        } catch (error) {
            if (error instanceof ProsodyUnavailableError) {
                throw new HttpError(503, `Prosody cannot be asked now (${error.code})`);
            }

            // The screen lists a database it cannot be read from as a trouble of its own.
            if (error instanceof DatabaseError && pathname === '/screen/api/state') {
                throw new HttpError(503, 'database');
            }
            throw error;
        }
    };
}
