/**
 * The coordinator service's API. The hospital's system calls it with the shared bearer secret, on the internal
 * network only. Encounters are identified by an opaque id; an HN appears only in the request that starts one and in
 * what is read back.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';

import type { CoordinatorService, VideoRefusal } from './coordinatorService.ts';
import { HttpError, readJson, send } from './http.ts';
import { errorCode, log } from './log.ts';
import { DatabaseError } from './mariadbClient.ts';
import { type IBypassDay, dayOf, isDay } from './nhso.ts';
import { ProsodyUnavailableError } from './prosody.ts';
import { createQuestionnaireRoutes } from './questionnaireRoutes.ts';
import { describeSent } from './questionnaires.ts';
import { RecorderBotUnavailableError } from './recorderBot.ts';
import {
    QUESTIONNAIRE_REFUSALS,
    STAGE_REFUSALS,
    VIDEO_REFUSALS,
    readQuestionnaire,
    readStage,
    readVideoChoice
} from './refusals.ts';
import type { IMove } from './rules.ts';
import type { ICoordinatorAuth } from './screenAuth.ts';
import { createAdminRoutes } from './adminRoutes.ts';
import { type IScreenSso, createScreenRoutes } from './screenRoutes.ts';
import { createStaffRoutes } from './staffRoutes.ts';
import { createSurveyRoutes } from './surveyRoutes.ts';
import type { WorkerRegistry } from './workerRegistry.ts';

/** Who the audit log names for a call with the shared bearer secret. */
const SYSTEM = 'system';
const MAX_HN_LENGTH = 128;

/** The period of a survey report without one. */
const DEFAULT_REPORT_DAYS = 30;

/**
 * Compares two secrets in constant time.
 *
 * @param {string} a - One secret.
 * @param {string} b - The other.
 * @returns {boolean}
 */
export function sameSecret(a: string, b: string): boolean {
    const digest = (s: string) => createHash('sha256').update(s).digest();

    return timingSafeEqual(digest(a), digest(b));
}

/**
 * Checks the HN of a request.
 *
 * @param {unknown} body - The request body.
 * @returns {string} The HN.
 */
function hnFrom(body: unknown): string {
    const hn = typeof body === 'object' && body !== null ? (body as { hn?: unknown; }).hn : undefined;

    if (typeof hn !== 'string' || !hn.trim()) {
        throw new HttpError(400, 'hn must be a non-empty string');
    }
    if (hn.length > MAX_HN_LENGTH) {
        throw new HttpError(400, `hn must be at most ${MAX_HN_LENGTH} characters`);
    }

    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(hn)) {
        throw new HttpError(400, 'hn is not usable');
    }

    return hn;
}

/**
 * Reads the optional parts of a request that starts an encounter: the visit number, center and clinic.
 *
 * @param {unknown} body - The request body.
 * @returns {Object}
 */
function attendanceFrom(body: unknown): { center?: string; clinic?: string; visitNumber?: string; } {
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const result: { center?: string; clinic?: string; visitNumber?: string; } = {};

    for (const key of [ 'center', 'clinic', 'visitNumber' ] as const) {
        const value = b[key];

        if (value === undefined) {
            continue;
        }
        // eslint-disable-next-line no-control-regex
        if (typeof value !== 'string' || !value.trim() || value.length > MAX_HN_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) {
            throw new HttpError(400, `${key} must be a non-empty string of at most ${MAX_HN_LENGTH} characters`);
        }
        result[key] = value;
    }

    return result;
}

/**
 * Describes an encounter for the API; the HN is only in what is read, never in the id. A stage of the history is
 * named by the pathway, or by its id when the configuration no longer has it.
 *
 * @param {CoordinatorService} service - The coordinator service.
 * @param {string} id - The encounter's id.
 * @returns {Object}
 */
function encounterBody(service: CoordinatorService, id: string) {
    const e = service.describeEncounter(id);

    if (!e) {
        throw new HttpError(404, 'no such encounter');
    }

    return {
        center: e.center,
        clinic: e.clinic,
        doctor: e.doctor,
        history: e.history,
        hn: e.hn,
        id: e.id,
        nhso: e.stage === 'done' ? undefined : service.nhsoStatuses()[e.id],
        pathway: e.pathway,
        stage: e.stage,
        stageName: e.stageName,
        stageStartedAt: e.stageStartedAt,
        startedAt: e.startedAt,
        unfinished: e.unfinished,
        visitNumber: e.visitNumber
    };
}

/**
 * Describes an NHSO bypass day for the API (ADR 0020).
 *
 * @param {IBypassDay|undefined} day - The day.
 * @returns {Object|undefined}
 */
function bypassBody(day: IBypassDay | undefined) {
    return day && {
        cancelledAt: day.cancelledAt,
        cancelledBy: day.cancelledBy,
        day: day.day,
        declaredAt: day.declaredAt,
        declaredBy: day.declaredBy
    };
}

/**
 * Describes a move for the API.
 *
 * @param {IMove} move - The move.
 * @returns {Object}
 */
function moveBody(move: IMove) {
    return { id: move.id, reason: move.reason, state: move.state };
}

/**
 * Reads a move request: who to move, and to which room.
 *
 * @param {unknown} body - The request body.
 * @returns {Object}
 */
function moveFrom(body: unknown): { endpointId: string; fromRoom: string; toRoom: string; } {
    const b = body as { from?: { endpointId?: unknown; room?: unknown; }; to?: { room?: unknown; }; } | null;
    const endpointId = b?.from?.endpointId;
    const fromRoom = b?.from?.room;
    const toRoom = b?.to?.room;

    if (typeof endpointId !== 'string' || typeof fromRoom !== 'string' || typeof toRoom !== 'string'
            || !endpointId || !fromRoom || !toRoom) {
        throw new HttpError(400, 'from.room, from.endpointId and to.room must be non-empty strings');
    }

    return { endpointId, fromRoom, toRoom };
}

/**
 * Reads a time of a report's period: ISO 8601, such as `2030-01-01T00:00:00+07:00`.
 *
 * @param {string|null} value - The query parameter.
 * @param {Date} fallback - The time without it.
 * @returns {Date}
 */
function reportTime(value: string | null, fallback: Date): Date {
    if (value === null) {
        return fallback;
    }

    const time = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/u.test(value) ? new Date(value) : undefined;

    if (!time || Number.isNaN(time.getTime())) {
        throw new HttpError(400, 'from and to must be ISO 8601 times, such as 2030-01-01T00:00:00+07:00');
    }

    return time;
}

/**
 * Creates the API server.
 *
 * @param {Object} options - Options.
 * @param {CoordinatorService} options.service - The coordinator service.
 * @param {string} options.build - The commit this image was built from, which the health check names, so that the night
 * pipeline can tell the new build is the one running (ADR 0025).
 * @param {Function} options.holdsLock - Whether this instance holds the active lock, for the health check; without it
 * the instance is the only one and always active.
 * @param {ICoordinatorAuth} options.screen - How coordinators sign in with the hospital issuer's token.
 * @param {IScreenSso} options.sso - How coordinators sign in through AuthMedPSU; without either there is no screen.
 * @param {string} options.secret - The shared bearer secret.
 * @param {ICoordinatorAuth} options.survey - The hospital's issuer with the patient marker, which a patient's token
 * must match to send a satisfaction survey; without it there is no survey.
 * @returns {Server}
 */
export function createApi({ build, holdsLock, pipelineSecret, screen, secret, service, sso, staff, survey, workers }: {
    build?: string;
    holdsLock?: () => boolean;

    /** The pipeline's own secret: it alone sets a worker draining; unset, nothing can (ADR 0014). */
    pipelineSecret?: string;
    screen?: ICoordinatorAuth;
    secret: string;
    service: CoordinatorService;
    sso?: IScreenSso;
    staff?: ICoordinatorAuth;
    survey?: ICoordinatorAuth;

    /** The workers that send heartbeats; unset, the workers are a fixed list and there is nothing to receive. */
    workers?: WorkerRegistry;
}): Server {
    /**
     * Handles the requests that act: starting an encounter, moving a participant and changing a stage. The system and
     * the coordinators' screen make the same ones, and the audit log names who made them.
     *
     * @param {IncomingMessage} req - The request.
     * @param {ServerResponse} res - The response.
     * @param {string} pathname - The path, without the screen's prefix.
     * @param {string} issuer - Who asks: `system`, or a coordinator's verified identity id.
     * @returns {Promise<boolean>} Whether it was one of them, and answered.
     */
    async function act(req: IncomingMessage, res: ServerResponse, pathname: string, issuer: string): Promise<boolean> {
        if (pathname === '/nhso/bypass' && req.method === 'GET') {
            send(res, 200, { bypass: bypassBody(service.bypassToday()) ?? null });

            return true;
        }
        if (pathname === '/nhso/bypass' && req.method === 'POST') {
            const { created, day } = await service.declareBypass(issuer);

            send(res, created ? 201 : 200, { bypass: bypassBody(day) });

            return true;
        }
        if (pathname === '/nhso/bypass/cancel' && req.method === 'POST') {
            const { day, refused } = await service.cancelBypass(issuer);

            if (refused) {
                send(res, 409, { error: refused });

                return true;
            }
            send(res, 200, { bypass: bypassBody(day) });

            return true;
        }
        if (pathname === '/encounters' && req.method === 'POST') {
            const body = await readJson(req);
            const hn = hnFrom(body);
            const attendance = attendanceFrom(body);

            try {
                const { encounter, refused } = await service.startEncounter(hn, attendance);

                if (refused === 'unknown_center' || refused === 'unknown_clinic') {
                    throw new HttpError(400, refused === 'unknown_center'
                        ? 'center is not a configured center' : 'clinic is not a clinic of the center');
                }
                send(res, encounter?.created ? 201 : 200,
                    { id: encounter?.id, stage: encounter?.stage, startedAt: encounter?.startedAt });
            } catch (error) {
                if (error instanceof RecorderBotUnavailableError) {
                    log.warn('could not start an encounter', { error: error.code });
                    throw new HttpError(503, `the recorder bot cannot record the room now (${error.code})`);
                }
                throw error;
            }

            return true;
        }
        if (pathname === '/moves' && req.method === 'POST') {
            const request = moveFrom(await readJson(req));

            try {
                const move = await service.requestMove(request, issuer);

                send(res, move.state === 'refused' ? 200 : 202, moveBody(move));
            } catch (error) {
                if (error instanceof ProsodyUnavailableError) {
                    log.warn('could not send a move', { error: error.code });
                    throw new HttpError(503, `Prosody cannot be asked now (${error.code})`);
                }
                throw error;
            }

            return true;
        }

        const questionnaireMatch = /^\/encounters\/([^/]+)\/questionnaires$/.exec(pathname);

        if (questionnaireMatch && req.method === 'POST') {
            const questionnaire = await readQuestionnaire(req);

            try {
                const { refused, sent } = await service.sendQuestionnaire(
                    decodeURIComponent(questionnaireMatch[1]), questionnaire, issuer);

                if (refused) {
                    throw new HttpError(...QUESTIONNAIRE_REFUSALS[refused]);
                }
                send(res, 201, { id: sent?.id });
            } catch (error) {
                if (error instanceof ProsodyUnavailableError) {
                    log.warn('could not send a questionnaire', { error: error.code });
                    throw new HttpError(503, `Prosody cannot be asked now (${error.code})`);
                }
                throw error;
            }

            return true;
        }

        const stageMatch = /^\/encounters\/([^/]+)\/stage$/.exec(pathname);

        if (stageMatch && req.method === 'POST') {
            const stage = await readStage(req);
            const { encounter, refused } = await service.changeStage(decodeURIComponent(stageMatch[1]), stage, issuer);

            if (refused) {
                throw new HttpError(...STAGE_REFUSALS[refused]);
            }
            send(res, 200, encounterBody(service, encounter?.id as string));

            return true;
        }

        const doctorMatch = /^\/encounters\/([^/]+)\/doctor$/.exec(pathname);

        if (doctorMatch && req.method === 'POST') {
            const doctor = (await readJson(req) as { doctor?: unknown; } | null)?.doctor;

            // eslint-disable-next-line no-control-regex
            const hasControl = typeof doctor === 'string' && /[\x00-\x1f\x7f]/.test(doctor);

            if (doctor !== null && (typeof doctor !== 'string' || !doctor.trim() || doctor.length > MAX_HN_LENGTH
                    || hasControl)) {
                throw new HttpError(400, `doctor must be a non-empty string of at most ${MAX_HN_LENGTH} characters, or null`);
            }

            const { encounter, refused } = await service.setDoctor(decodeURIComponent(doctorMatch[1]), doctor, issuer);

            if (refused === 'unknown_encounter') {
                throw new HttpError(404, 'no such encounter');
            }
            if (refused === 'encounter_closed') {
                throw new HttpError(409, 'the encounter is done');
            }
            send(res, 200, encounterBody(service, encounter?.id as string));

            return true;
        }

        const choiceMatch = /^\/encounters\/([^/]+)\/video-choice$/.exec(pathname);

        if (choiceMatch && req.method === 'POST') {
            const asked = await readVideoChoice(req);
            const { refused } = await service.setVideo(decodeURIComponent(choiceMatch[1]), asked.stage, asked.video, issuer);

            if (refused) {
                throw new HttpError(...VIDEO_REFUSALS[refused]);
            }
            send(res, 200, { stage: asked.stage, video: asked.video });

            return true;
        }

        const videoMatch = /^\/encounters\/([^/]+)\/video(\/stop)?$/.exec(pathname);

        if (videoMatch && req.method === 'POST') {
            const encounterId = decodeURIComponent(videoMatch[1]);
            let refused: VideoRefusal | undefined;
            let video: string | undefined;

            if (videoMatch[2]) {
                ({ refused } = await service.stopVideo(encounterId, issuer));
            } else {
                const asked = (await readJson(req) as { video?: unknown; } | null)?.video;

                if (asked !== undefined && (typeof asked !== 'string' || !asked)) {
                    throw new HttpError(400, 'video must be a non-empty string');
                }
                ({ refused, video } = await service.playVideo(encounterId, issuer, asked));
            }
            if (refused) {
                throw new HttpError(...VIDEO_REFUSALS[refused]);
            }
            send(res, 200, { video });

            return true;
        }

        return false;
    }

    const handleScreen = createScreenRoutes({ act, screen, service, sso });
    const handleAdmin = createAdminRoutes({ sso: sso && { accounts: sso.accounts, sessionKey: sso.sessionKey } });
    const handleSurvey = createSurveyRoutes({ auth: survey, service });
    const handleStaff = createStaffRoutes({ auth: staff, service });

    // The patient's client answers a questionnaire with the same patient token as the survey.
    const handleQuestionnaire = createQuestionnaireRoutes({ auth: survey, service });

    /**
     * Handles one request.
     *
     * @param {IncomingMessage} req - The request.
     * @param {ServerResponse} res - The response.
     * @returns {Promise<void>}
     */
    async function handle(req: IncomingMessage, res: ServerResponse) {
        const [ scheme, token ] = (req.headers.authorization ?? '').split(' ');

        const path = new URL(req.url ?? '/', 'http://localhost').pathname;

        if (path === '/admin' || path.startsWith('/admin/')) {
            await handleAdmin(req, res, scheme === 'Bearer' ? token : undefined);

            return;
        }
        if (path.startsWith('/screen')) {
            await handleScreen(req, res, scheme === 'Bearer' ? token : undefined);

            return;
        }
        if (path === '/questionnaire') {
            await handleQuestionnaire(req, res, scheme === 'Bearer' ? token : undefined);

            return;
        }
        if (path === '/staff' || path.startsWith('/staff/')) {
            await handleStaff(req, res, scheme === 'Bearer' ? token : undefined);

            return;
        }
        if (path === '/survey') {
            await handleSurvey(req, res, scheme === 'Bearer' ? token : undefined);

            return;
        }

        // A worker's heartbeat carries the worker's own secret, not the system's (ADR 0014).
        if (path === '/workers/heartbeat' && req.method === 'POST' && workers) {
            let reply;
            let takenOver: string[] = [];

            try {
                const heartbeat = await readJson(req);

                reply = workers.heartbeat(scheme === 'Bearer' ? token : undefined, heartbeat);
                // The answer tells a worker that was cut off which of its consultations were taken over (ADR 0016).
                // The list also tells which of its consultations ended; an older recorder bot sends none, and nothing is
                // learnt from it.
                const { consultations, id } = heartbeat as { consultations?: unknown; id?: unknown; };

                if (Array.isArray(consultations)) {
                    const running = consultations.filter((c): c is string => typeof c === 'string').slice(0, 1000);

                    takenOver = service.takenOverFrom(String(id), running);
                    service.endConsultationsNotRunning(String(id), running);
                }
            } catch (error) {
                if (error instanceof HttpError && error.status === 401) {
                    res.setHeader('www-authenticate', 'Bearer');
                }
                throw error;
            }
            send(res, 200, { status: 'ok', ...reply, takenOver });

            return;
        }

        // Setting a worker draining is the pipeline's alone: the hospital system's secret is refused, not only a wrong one.
        const drainMatch = /^\/workers\/([^/]+)\/draining$/u.exec(path);

        if (drainMatch && req.method === 'PUT' && workers) {
            if (!pipelineSecret || scheme !== 'Bearer' || !token || !sameSecret(token, pipelineSecret)) {
                if (scheme === 'Bearer' && token && sameSecret(token, secret)) {
                    throw new HttpError(403, 'only the pipeline sets a worker draining');
                }
                res.setHeader('www-authenticate', 'Bearer');
                throw new HttpError(401, 'missing or wrong bearer secret');
            }

            const body = await readJson(req) as { draining?: unknown; } | null;
            const id = decodeURIComponent(drainMatch[1]);

            if (typeof body?.draining !== 'boolean') {
                throw new HttpError(400, 'draining must be true or false');
            }
            workers.setDraining(id, body.draining);
            send(res, 200, { draining: body.draining, id });

            return;
        }

        // The pipeline may read the list of workers, to wait until a draining one runs nothing.
        const pipelineReads = req.method === 'GET' && path === '/workers' && pipelineSecret && scheme === 'Bearer'
            && token && sameSecret(token, pipelineSecret);

        if (!pipelineReads && (scheme !== 'Bearer' || !token || !sameSecret(token, secret))) {
            res.setHeader('www-authenticate', 'Bearer');
            throw new HttpError(401, 'missing or wrong bearer secret');
        }

        const { pathname } = new URL(req.url ?? '/', 'http://localhost');

        if (pathname === '/health' && req.method === 'GET') {
            const active = holdsLock ? holdsLock() : true;

            send(res, active ? 200 : 503, {
                active,
                build: build || 'unknown',
                openEncounters: service.state.encounters.filter(e => e.stage !== 'done').length,
                status: active ? 'ok' : 'standby'
            });

            return;
        }
        if (pathname === '/workers' && req.method === 'GET' && workers) {
            send(res, 200, { workers: workers.list() });

            return;
        }
        if (await act(req, res, pathname, SYSTEM)) {
            return;
        }
        if (pathname === '/rooms' && req.method === 'GET') {
            try {
                send(res, 200, { rooms: await service.rooms() });
            } catch (error) {
                if (error instanceof ProsodyUnavailableError) {
                    log.warn('could not read the rooms', { error: error.code });
                    throw new HttpError(503, `Prosody cannot be asked now (${error.code})`);
                }
                throw error;
            }

            return;
        }
        if (pathname === '/audit' && req.method === 'GET') {
            const limit = Math.min(Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('limit')) || 100, 1000);

            send(res, 200, { entries: service.audit(limit) });

            return;
        }
        if (pathname === '/surveys.csv' && req.method === 'GET') {
            const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
            const to = reportTime(query.get('to'), new Date());
            const from = reportTime(query.get('from'), new Date(to.getTime() - (DEFAULT_REPORT_DAYS * 24 * 60 * 60 * 1000)));

            res.writeHead(200, {
                'cache-control': 'no-store',
                'content-disposition': 'attachment; filename="surveys.csv"',
                'content-type': 'text/csv; charset=utf-8'
            });
            res.end(service.surveyReport(from, to, SYSTEM));

            return;
        }
        if (pathname === '/nhso-bypass.csv' && req.method === 'GET') {
            const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
            const to = query.get('to') ?? dayOf(new Date(), service.timeZone);
            const from = query.get('from')
                ?? (isDay(to) ? dayOf(new Date(Date.parse(to) - (DEFAULT_REPORT_DAYS * 24 * 60 * 60 * 1000)), 'UTC') : '');

            if (!isDay(from) || !isDay(to)) {
                throw new HttpError(400, 'from and to must be days, as YYYY-MM-DD');
            }
            res.writeHead(200, {
                'cache-control': 'no-store',
                'content-disposition': 'attachment; filename="nhso-bypass.csv"',
                'content-type': 'text/csv; charset=utf-8'
            });
            res.end(service.bypassReport(from, to, SYSTEM));

            return;
        }
        if (pathname === '/queues' && req.method === 'GET') {
            const queues = service.queues();
            const hnOf = (id: string) => service.state.encounters.find(e => e.id === id)?.hn;

            send(res, 200, {
                examination: service.examinationQueues(),
                queues: Object.fromEntries(Object.entries(queues).map(([ stage, entries ]) =>
                    [ stage, entries.map(e => ({ ...e, hn: hnOf(e.encounterId) })) ]))
            });

            return;
        }

        if (pathname === '/questionnaires' && req.method === 'GET') {
            send(res, 200, { questionnaires: service.questionnaireCatalogue() });

            return;
        }

        const answersMatch = /^\/encounters\/([^/]+)\/questionnaires$/.exec(pathname);

        if (answersMatch && req.method === 'GET') {
            const sent = service.questionnairesOf(decodeURIComponent(answersMatch[1]));

            if (!sent) {
                throw new HttpError(404, 'no such encounter');
            }
            send(res, 200, { questionnaires: sent.map(describeSent) });

            return;
        }

        const consultationsMatch = /^\/encounters\/([^/]+)\/consultations$/.exec(pathname);

        if (consultationsMatch && req.method === 'GET') {
            const found = service.consultationsOf(decodeURIComponent(consultationsMatch[1]));

            if (!found) {
                throw new HttpError(404, 'no such encounter');
            }
            send(res, 200, { consultations: found.map(c => ({
                endedAt: c.endedAt, id: c.id, recorderBot: c.recorderBot, recording: c.recording, startedAt: c.startedAt
            })) });

            return;
        }

        const encounterMatch = /^\/encounters\/([^/]+)$/.exec(pathname);

        if (encounterMatch && req.method === 'GET') {
            send(res, 200, encounterBody(service, decodeURIComponent(encounterMatch[1])));

            return;
        }

        const moveMatch = /^\/moves\/([^/]+)$/.exec(pathname);

        if (moveMatch && req.method === 'GET') {
            const move = service.state.moves.find(m => m.id === decodeURIComponent(moveMatch[1]));

            if (!move) {
                throw new HttpError(404, 'no such move');
            }
            send(res, 200, moveBody(move));

            return;
        }

        throw new HttpError(404, 'not found');
    }

    return createServer((req, res) => {
        handle(req, res).catch(error => {
            if (error instanceof HttpError) {
                send(res, error.status, { error: error.message });
            } else if (error instanceof DatabaseError) {
                // What needs the database was refused before anything was done, so the caller can ask again later.
                log.warn('refused: the database cannot be written', { error: errorCode(error) });
                send(res, 503, { error: 'the database cannot be written now; nothing was done' });
            } else {
                log.error('API request failed', { error: errorCode(error) });
                send(res, 500, { error: 'internal error' });
            }
        });
    });
}
