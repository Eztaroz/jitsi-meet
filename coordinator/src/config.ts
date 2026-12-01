import { readFileSync } from 'node:fs';

import type { IAuthMedPsuConfig } from './authMedPsu.ts';
import type { IHisConfig } from './his.ts';
import type { IMariaDbConfig } from './mariadbStore.ts';
import { DONE, EXAMINATION, WAITING, pathwaysOf } from './pathways.ts';
import { loadQuestionnaires } from './questionnaires.ts';
import {
    type IClinic,
    type ILayout,
    type IPathway,
    type IRoleMarker,
    type IRoleMarkers,
    type IStation,
    type IVideo,
    parseRoleMarker,
    sameRoom
} from './rooms.ts';
import { sessionKeyFrom } from './screenSession.ts';
import { DEFAULT_PLAY_TIMEOUT_MS } from './videoPlayer.ts';

/**
 * The coordinator service's settings, read from environment variables. `coordinator/deploy/README.md` documents each.
 */

export interface IConfig {

    /** The port the API listens on. */
    apiPort: number;

    /** The shared bearer secret the hospital's system must send. */
    apiSecret: string;

    /** The key of the references to patients' rooms in the audit log (`COORDINATOR_AUDIT_KEY`; the API secret by default). */
    auditKey: string;

    /** The directory holding the SQLite database; mount a volume here. Not used when `database` is set. */
    dataDir: string;

    /** The MariaDB that keeps the state, when `COORDINATOR_MARIADB_HOST` is set (ADR 0015). Unset, SQLite in `dataDir` does. */
    database?: IMariaDbConfig;

    /**
     * The appointments script on a host that may read the HIS, asked for each waiting patient's appointments today
     * when `COORDINATOR_HIS_URL` is set (ADR 0019, ADR 0023). Unset, every encounter is started by a coordinator or the
     * hospital's system.
     */
    his?: IHisConfig;

    /**
     * The script that answers with the day's telemed appointments, asked every `everyMs` when
     * `COORDINATOR_HIS_TELEMED_URL` is set (ADR 0026). Unset, they are not read.
     */
    hisTelemed?: IHisConfig & { everyMs: number; };

    /** The center, its stations and each station's lounge (`COORDINATOR_ROOMS_FILE`). */
    layout: ILayout;

    /**
     * The pipeline's own secret (`COORDINATOR_PIPELINE_SECRET`): it alone sets a worker draining. Unset, nobody can.
     * It is not a worker's secret and not the hospital system's.
     */
    pipelineSecret?: string;

    /** Prosody's HTTP base URL, where the coordinator API module listens. Internal network only. */
    prosodyUrl: string;

    /** The recorder bots that record the consultations (ADR 0014): a fixed list; none when heartbeats are used. */
    recorderBots: IWorkerConfig[];

    /** How long encounters and audit entries are kept, in milliseconds. Older ones are deleted. */
    retentionMs: number;

    /** How often the retention sweep runs, in milliseconds. */
    retentionSweepMs: number;

    /** Which verified identities are patients and which staff. */
    roleMarkers: IRoleMarkers;

    /**
     * How coordinators sign in to the screen. Unset, there is no screen. `keys` is where the hospital issuer's public
     * keys are: a directory, or the URL of a key server, as `<source>/<SHA-256 of the key id>.pem`.
     */
    screen?: {
        acceptedAudiences: string[];
        acceptedIssuers: string[];
        keys: string;
        marker: IRoleMarker;
    };

    /** The service's key id and its PEM private key; Prosody has the public key (ADR 0009). */
    signingKey: { kid: string; privateKey: string; };

    /**
     * Signing coordinators in to the screen through AuthMedPSU, when `COORDINATOR_AUTHMEDPSU_CLIENT_ID` is set
     * (ADR 0022). `sessionKey` signs the screen's own session tokens, which last `sessionTtlMs`.
     */
    sso?: { authMedPsu: IAuthMedPsuConfig; sessionKey: Buffer | string; sessionTtlMs: number; };

    /** The IANA time zone whose midnight closes the day's encounters. */
    timeZone: string;

    /** What the destination tokens claim, as Prosody is set to accept them (ADR 0009). */
    token: { audience: string; issuer: string; subject: string; };

    /**
     * The video player service, which plays the waiting videos (`COORDINATOR_VIDEO_PLAYER_URL`); unset, there are no
     * videos. `baseUrl` is where the web server hosts the videos' files.
     */
    videoPlayer?: { baseUrl: string; playTimeoutMs: number; workers: IWorkerConfig[]; };

    /**
     * The file of the workers' ids and secrets (`COORDINATOR_WORKER_SECRETS_FILE`). Set, the workers send heartbeats
     * and the fixed list is not used; the file is read again without a restart (ADR 0014).
     */
    workerSecretsFile?: string;
}

/** A worker's id, base URL and bearer secret. */
export interface IWorkerConfig {
    id: string;
    secret: string;
    url: string;
}

/**
 * Reads a required setting.
 *
 * @param {NodeJS.ProcessEnv} env - The environment.
 * @param {string} name - The variable.
 * @returns {string}
 */
function required(env: NodeJS.ProcessEnv, name: string): string {
    const value = env[name]?.trim();

    if (!value) {
        throw new Error(`${name} must be set`);
    }

    return value;
}

/**
 * Reads where the MariaDB is. The user needs rights on its own schema only (`coordinator/deploy/README.md`).
 *
 * @param {NodeJS.ProcessEnv} env - The environment.
 * @returns {IMariaDbConfig}
 */
export function mariaDbConfig(env: NodeJS.ProcessEnv): IMariaDbConfig {
    return {
        database: required(env, 'COORDINATOR_MARIADB_DATABASE'),
        host: required(env, 'COORDINATOR_MARIADB_HOST'),
        password: required(env, 'COORDINATOR_MARIADB_PASSWORD'),
        port: Number(env.COORDINATOR_MARIADB_PORT ?? 3306),
        user: required(env, 'COORDINATOR_MARIADB_USER')
    };
}

/** The shortest key the appointments script takes for its JWTs (its `$JWT_SECRET`). */
const HIS_SECRET_MIN_LENGTH = 32;

/**
 * Reads where one of the HIS's scripts is (ADR 0023): the service may not connect to the HIS's database, so it asks
 * scripts on a host that may. They share the secret, the issuer and the timeout.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, with the script's URL set.
 * @param {string} urlName - The variable of the script's URL.
 * @returns {IHisConfig}
 */
export function hisConfig(env: NodeJS.ProcessEnv, urlName = 'COORDINATOR_HIS_URL'): IHisConfig {
    const url = required(env, urlName);
    let protocol: string;

    try {
        protocol = new URL(url).protocol;
    } catch {
        throw new Error(`${urlName} must be an absolute URL`);
    }
    if (protocol !== 'https:' && protocol !== 'http:') {
        throw new Error(`${urlName} must be an http or https URL`);
    }

    const secret = required(env, 'COORDINATOR_HIS_SECRET');

    if (secret.length < HIS_SECRET_MIN_LENGTH) {
        throw new Error(`COORDINATOR_HIS_SECRET must be at least ${HIS_SECRET_MIN_LENGTH} characters, as the script requires`);
    }

    const seconds = Number(env.COORDINATOR_HIS_TIMEOUT_SECONDS ?? 10);

    if (!(seconds > 0)) {
        throw new Error('COORDINATOR_HIS_TIMEOUT_SECONDS must be a number of seconds above 0');
    }

    // The script's $JWT_ISSUER, which it compares to the letter.
    const issuer = env.COORDINATOR_HIS_TOKEN_ISSUER?.trim() || 'telemed-coordinator';

    return { issuer, secret, timeoutMs: seconds * 1000, url };
}

/** A day: reading the day's appointments less often than that would never read some days. */
const HIS_EVERY_MINUTES_MAX = 24 * 60;

/**
 * Reads where the script of the day's telemed appointments is, and how often to ask it (ADR 0026).
 *
 * @param {NodeJS.ProcessEnv} env - The environment, with `COORDINATOR_HIS_TELEMED_URL` set.
 * @returns {Object}
 */
function hisTelemedConfig(env: NodeJS.ProcessEnv): NonNullable<IConfig['hisTelemed']> {
    const config = hisConfig(env, 'COORDINATOR_HIS_TELEMED_URL');

    // Compose passes an unset variable as empty.
    const minutes = Number(env.COORDINATOR_HIS_APPOINTMENTS_EVERY_MINUTES?.trim() || 5);

    if (!Number.isInteger(minutes) || minutes < 1 || minutes > HIS_EVERY_MINUTES_MAX) {
        throw new Error('COORDINATOR_HIS_APPOINTMENTS_EVERY_MINUTES must be a whole number of minutes, from 1 to '
            + `${HIS_EVERY_MINUTES_MAX}`);
    }

    return { ...config, everyMs: minutes * 60_000 };
}

/** The screen's path that AuthMedPSU sends the coordinator back to, behind the web server's prefix. */
const SSO_CALLBACK_PATH = '/screen/sso/callback';

/**
 * Reads how coordinators sign in through AuthMedPSU (ADR 0022). The defaults are production's; dev's login page is
 * `https://medhr.medicine.psu.ac.th/auth/authorize` and its API `https://medhr.medicine.psu.ac.th/auth`.
 *
 * @param {NodeJS.ProcessEnv} env - The environment, with `COORDINATOR_AUTHMEDPSU_CLIENT_ID` set.
 * @param {string} apiSecret - The shared bearer secret, which the session key is derived from when none is set.
 * @returns {IConfig['sso']}
 */
export function ssoConfig(env: NodeJS.ProcessEnv, apiSecret: string): NonNullable<IConfig['sso']> {
    const redirectUri = required(env, 'COORDINATOR_AUTHMEDPSU_REDIRECT_URI');
    let path: string;

    try {
        path = new URL(redirectUri).pathname;
    } catch {
        throw new Error('COORDINATOR_AUTHMEDPSU_REDIRECT_URI must be an absolute URL');
    }

    // The callback is served at this path only, and the screen is found from it: anything else could never sign in.
    if (!path.endsWith(SSO_CALLBACK_PATH)) {
        throw new Error(`COORDINATOR_AUTHMEDPSU_REDIRECT_URI must end with ${SSO_CALLBACK_PATH}, as https://<deployment>/coordinator${
            SSO_CALLBACK_PATH}`);
    }

    const hours = Number(env.COORDINATOR_SCREEN_SESSION_HOURS ?? 12);

    if (!(hours > 0)) {
        throw new Error('COORDINATOR_SCREEN_SESSION_HOURS must be a number of hours above 0');
    }

    return {
        authMedPsu: {
            baseUrl: env.COORDINATOR_AUTHMEDPSU_BASE_URL?.trim() || 'https://auth.medicine.psu.ac.th',
            clientId: required(env, 'COORDINATOR_AUTHMEDPSU_CLIENT_ID'),
            loginPage: env.COORDINATOR_AUTHMEDPSU_LOGIN_PAGE?.trim() || 'https://auth.medicine.psu.ac.th/auth/authorize',
            redirectUri,

            // Not `openid` until AuthMedPSU can sign ID tokens: it answers 503 to it (ADR 0022).
            scopes: env.COORDINATOR_AUTHMEDPSU_SCOPES?.trim() || 'profile',
            timeoutMs: Number(env.COORDINATOR_AUTHMEDPSU_TIMEOUT_SECONDS ?? 10) * 1000
        },
        sessionKey: env.COORDINATOR_SCREEN_SESSION_KEY?.trim() || sessionKeyFrom(apiSecret),
        sessionTtlMs: hours * 60 * 60 * 1000
    };
}

/**
 * Loads the settings.
 *
 * @param {NodeJS.ProcessEnv} env - The environment.
 * @returns {IConfig}
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): IConfig {
    // The HIS's database was once read directly; policy forbids it. Refused rather than ignored, so that a deployment
    // that set it does not quietly lose its encounters from appointments (ADR 0023).
    if (env.COORDINATOR_HIS_HOST?.trim()) {
        throw new Error('COORDINATOR_HIS_HOST is no longer read: the HIS is read through the appointments script, '
            + 'COORDINATOR_HIS_URL and COORDINATOR_HIS_SECRET (ADR 0023)');
    }

    const config = buildConfig(env);

    // Without the marker the video player's own participant would be taken for a patient or for staff.
    if (config.videoPlayer && !config.roleMarkers.videoPlayer) {
        throw new Error('COORDINATOR_VIDEO_PLAYER_MARKER must be set when COORDINATOR_VIDEO_PLAYER_URL is');
    }

    return config;
}

/**
 * Reads the settings from the environment.
 *
 * @param {NodeJS.ProcessEnv} env - The environment.
 * @returns {IConfig}
 */
function buildConfig(env: NodeJS.ProcessEnv): IConfig {
    const workerSecretsFile = env.COORDINATOR_WORKER_SECRETS_FILE?.trim() || undefined;
    const workers = loadWorkers(env.COORDINATOR_WORKERS_FILE?.trim());
    const playTimeoutMs = Number(env.COORDINATOR_VIDEO_PLAY_TIMEOUT_SECONDS ?? DEFAULT_PLAY_TIMEOUT_MS / 1000) * 1000;

    return {
        apiPort: Number(env.COORDINATOR_API_PORT ?? 8091),
        apiSecret: required(env, 'COORDINATOR_API_SECRET'),
        dataDir: env.COORDINATOR_DATA_DIR?.trim() || '/var/lib/coordinator',
        ...env.COORDINATOR_MARIADB_HOST?.trim() ? { database: mariaDbConfig(env) } : {},
        auditKey: env.COORDINATOR_AUDIT_KEY?.trim() || required(env, 'COORDINATOR_API_SECRET'),
        retentionMs: Number(env.COORDINATOR_RETENTION_DAYS ?? 90) * 24 * 60 * 60 * 1000,
        retentionSweepMs: Number(env.COORDINATOR_RETENTION_SWEEP_SECONDS ?? 3600) * 1000,
        screen: env.COORDINATOR_ISSUER_KEYS?.trim()
            ? {
                acceptedAudiences: (env.COORDINATOR_ACCEPTED_AUDIENCES ?? 'jitsi').split(',').map(a => a.trim()).filter(Boolean),
                acceptedIssuers: (env.COORDINATOR_ACCEPTED_ISSUERS ?? 'chat').split(',').map(a => a.trim()).filter(Boolean),
                keys: env.COORDINATOR_ISSUER_KEYS.trim(),
                marker: parseRoleMarker(env.COORDINATOR_COORDINATOR_MARKER ?? 'user.hospital_role=coordinator',
                    'COORDINATOR_COORDINATOR_MARKER') as IRoleMarker
            }
            : undefined,
        timeZone: loadTimeZone(env.COORDINATOR_TIME_ZONE?.trim()),
        ...env.COORDINATOR_HIS_URL?.trim() ? { his: hisConfig(env) } : {},
        ...env.COORDINATOR_HIS_TELEMED_URL?.trim() ? { hisTelemed: hisTelemedConfig(env) } : {},
        layout: loadLayout(env.COORDINATOR_ROOMS_FILE?.trim()),
        prosodyUrl: required(env, 'COORDINATOR_PROSODY_URL').replace(/\/+$/u, ''),
        recorderBots: workerSecretsFile ? [] : workers.recorderBots ?? [ {
            id: 'recorder-bot',
            secret: required(env, 'COORDINATOR_RECORDER_BOT_SECRET'),
            url: required(env, 'COORDINATOR_RECORDER_BOT_URL').replace(/\/+$/u, '')
        } ],
        roleMarkers: {
            patient: parseRoleMarker(env.COORDINATOR_PATIENT_MARKER, 'COORDINATOR_PATIENT_MARKER'),
            staff: parseRoleMarker(env.COORDINATOR_STAFF_MARKER, 'COORDINATOR_STAFF_MARKER'),
            videoPlayer: parseRoleMarker(env.COORDINATOR_VIDEO_PLAYER_MARKER, 'COORDINATOR_VIDEO_PLAYER_MARKER')
        },
        videoPlayer: workerSecretsFile
            ? env.COORDINATOR_VIDEO_BASE_URL?.trim() ? { baseUrl: env.COORDINATOR_VIDEO_BASE_URL.trim(), playTimeoutMs, workers: [] } : undefined
            : workers.videoPlayers || env.COORDINATOR_VIDEO_PLAYER_URL?.trim()
                ? {
                    baseUrl: required(env, 'COORDINATOR_VIDEO_BASE_URL'),
                    playTimeoutMs,
                    workers: workers.videoPlayers ?? [ {
                        id: 'video-player',
                        secret: required(env, 'COORDINATOR_VIDEO_PLAYER_SECRET'),
                        url: required(env, 'COORDINATOR_VIDEO_PLAYER_URL').replace(/\/+$/u, '')
                    } ]
                }
                : undefined,
        token: {
            audience: env.COORDINATOR_TOKEN_AUDIENCE?.trim() || 'jitsi',
            issuer: env.COORDINATOR_TOKEN_ISSUER?.trim() || 'coordinator',
            subject: required(env, 'COORDINATOR_TOKEN_SUBJECT')
        },
        pipelineSecret: env.COORDINATOR_PIPELINE_SECRET?.trim() || undefined,
        signingKey: {
            kid: required(env, 'COORDINATOR_SIGNING_KID'),
            privateKey: readFileSync(required(env, 'COORDINATOR_SIGNING_KEY_FILE'), 'utf8')
        },
        ...env.COORDINATOR_AUTHMEDPSU_CLIENT_ID?.trim() ? { sso: ssoConfig(env, required(env, 'COORDINATOR_API_SECRET')) } : {},
        workerSecretsFile
    };
}

/** A worker on the list of secrets: it says where it is itself, in its heartbeat. */
export interface IWorkerSecret {
    id: string;
    secret: string;
}

/**
 * Reads the list of workers and their secrets, which the coordinator service reads again without a restart:
 * `{"recorderBots": [{"id", "secret"}], "videoPlayers": [...]}`. A kind left out has no workers.
 *
 * @param {string} file - The file.
 * @returns {{ recorderBots: IWorkerSecret[]; videoPlayers: IWorkerSecret[]; }}
 * @throws {Error} When the file is malformed, a worker lacks an id or a secret, or two share an id.
 */
export function loadWorkerSecrets(file: string): { recorderBots: IWorkerSecret[]; videoPlayers: IWorkerSecret[]; } {
    const fail = (why: string) => new Error(`${file}: ${why}`);
    let raw: Record<string, unknown>;

    try {
        raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        throw fail(`cannot be read as JSON (${(error as Error).message})`);
    }

    const ids = new Set<string>();
    const list = (key: string): IWorkerSecret[] => {
        if (raw[key] === undefined) {
            return [];
        }
        if (!Array.isArray(raw[key])) {
            throw fail(`"${key}" must be a list`);
        }

        return (raw[key] as Record<string, unknown>[]).map(w => {
            for (const field of [ 'id', 'secret' ]) {
                if (typeof w?.[field] !== 'string' || !(w[field] as string).trim()) {
                    throw fail(`every worker needs an "id" and a "secret" (missing "${field}" in "${key}")`);
                }
            }
            if (ids.has(w.id as string)) {
                throw fail(`two workers are "${w.id}"`);
            }
            ids.add(w.id as string);

            return { id: w.id as string, secret: w.secret as string };
        });
    };

    return { recorderBots: list('recorderBots'), videoPlayers: list('videoPlayers') };
}

/**
 * Reads the fixed list of workers: `{"recorderBots": [{"id", "url", "secret"}], "videoPlayers": [...]}`. A kind left out
 * falls back to the single worker of the `COORDINATOR_RECORDER_BOT_*` and `COORDINATOR_VIDEO_PLAYER_*` settings.
 *
 * @param {string|undefined} file - The file; unset for none.
 * @returns {{ recorderBots?: IWorkerConfig[]; videoPlayers?: IWorkerConfig[]; }}
 * @throws {Error} When the file is malformed, a worker lacks an id, a URL or a secret, or two share an id.
 */
export function loadWorkers(file: string | undefined): { recorderBots?: IWorkerConfig[]; videoPlayers?: IWorkerConfig[]; } {
    if (!file) {
        return {};
    }

    const fail = (why: string) => new Error(`${file}: ${why}`);
    let raw: Record<string, unknown>;

    try {
        raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        throw fail(`cannot be read as JSON (${(error as Error).message})`);
    }

    const ids = new Set<string>();
    const list = (key: string): IWorkerConfig[] | undefined => {
        if (raw[key] === undefined) {
            return undefined;
        }
        if (!Array.isArray(raw[key]) || !raw[key].length) {
            throw fail(`"${key}" must be a list with at least one worker`);
        }

        return (raw[key] as Record<string, unknown>[]).map(w => {
            for (const field of [ 'id', 'url', 'secret' ]) {
                if (typeof w?.[field] !== 'string' || !(w[field] as string).trim()) {
                    throw fail(`every worker needs an "id", a "url" and a "secret" (missing "${field}" in "${key}")`);
                }
            }
            if (ids.has(w.id as string)) {
                throw fail(`two workers are "${w.id}"`);
            }
            ids.add(w.id as string);

            return { id: w.id as string, secret: w.secret as string, url: (w.url as string).trim().replace(/\/+$/u, '') };
        });
    };

    return { recorderBots: list('recorderBots'), videoPlayers: list('videoPlayers') };
}

/**
 * Checks the catalogue of waiting videos: each has an id, a title and a file, and the ids are unique.
 *
 * @param {unknown} raw - The "videos"; unset for none.
 * @param {Function} fail - Makes the error to throw.
 * @returns {IVideo[]|undefined}
 */
function loadVideos(raw: unknown, fail: (why: string) => Error): IVideo[] | undefined {
    if (raw === undefined) {
        return undefined;
    }
    if (!Array.isArray(raw)) {
        throw fail('"videos" must be a list');
    }

    const ids = new Set<string>();

    return (raw as Record<string, unknown>[]).map(v => {
        for (const key of [ 'id', 'title', 'file' ]) {
            if (typeof v[key] !== 'string' || !(v[key] as string).trim()) {
                throw fail(`every video needs an "id", a "title" and a "file" (missing "${key}")`);
            }
        }
        if (ids.has(v.id as string)) {
            throw fail(`two videos are "${v.id}"`);
        }
        ids.add(v.id as string);

        return { file: v.file as string, id: v.id as string, title: v.title as string };
    });
}

interface IRawCenter {
    clinics?: IClinic[];
    id?: unknown;
    pathway?: string;
    pathways?: unknown;
    stations?: unknown;
}

/**
 * Checks the pathways of a center: each starts with `waiting` and ends with `done`, and its stages are unique, each
 * with a name.
 *
 * @param {unknown} raw - The center's "pathways"; unset for none.
 * @param {Function} fail - Makes the error to throw.
 * @returns {IPathway[]|undefined}
 */
function loadPathways(raw: unknown, fail: (why: string) => Error): IPathway[] | undefined {
    if (raw === undefined) {
        return undefined;
    }
    if (!Array.isArray(raw)) {
        throw fail('"pathways" must be a list');
    }

    const text = (value: unknown) => typeof value === 'string' && value.trim() !== '';
    const ids: string[] = [];

    return (raw as { id?: unknown; stages?: unknown; }[]).map(p => {
        if (!text(p.id) || !Array.isArray(p.stages)) {
            throw fail('every pathway needs an "id" and its "stages"');
        }
        if (ids.includes(p.id as string)) {
            throw fail(`two pathways are "${p.id}"`);
        }
        ids.push(p.id as string);

        const stages = (p.stages as { defaultVideo?: unknown; id?: unknown; name?: unknown; }[]).map(s => {
            if (!text(s.id)) {
                throw fail(`a stage of pathway "${p.id}" has no "id"`);
            }
            if (!text(s.name)) {
                throw fail(`stage "${s.id}" of pathway "${p.id}" needs a "name"`);
            }

            return {
                id: s.id as string,
                name: s.name as string,
                ...text(s.defaultVideo) ? { defaultVideo: s.defaultVideo as string } : {}
            };
        });

        if (stages[0]?.id !== WAITING) {
            throw fail(`pathway "${p.id}" must start with the stage "${WAITING}"`);
        }
        if (stages.length < 2 || stages.at(-1)?.id !== DONE) {
            throw fail(`pathway "${p.id}" must end with the stage "${DONE}"`);
        }

        const seen = new Set<string>();

        for (const s of stages) {
            if (seen.has(s.id)) {
                throw fail(`pathway "${p.id}" has the stage "${s.id}" twice`);
            }
            seen.add(s.id);
        }

        return { id: p.id as string, stages };
    });
}

interface IRawStation {
    id?: unknown;
    lounge?: unknown;
    stage?: unknown;
    stages?: unknown;
}

/**
 * Reads the stages a station of the rooms file serves: its `stage`, or its `stages` (ADR 0018).
 *
 * @param {IRawStation} station - The station as the file writes it.
 * @param {string[]} servable - The stages of the center's pathways a station can serve: all but waiting and done.
 * @param {Function} fail - Makes the error, from the reason.
 * @returns {string[]} At least one stage.
 * @throws {Error} When the station names no stage, both forms, a stage twice, a stage it cannot serve, or examination
 * with another stage.
 */
function stationStages(station: IRawStation, servable: string[], fail: (why: string) => Error): string[] {
    const choices = `stages of the center's pathways other than "${WAITING}" and "${DONE}" (${servable.join(', ')})`;

    if (station.stage !== undefined && station.stages !== undefined) {
        throw fail('names both "stage" and "stages": name one stage with "stage", or several with "stages"');
    }

    const stages = station.stages === undefined ? [ station.stage ] : station.stages;

    if (!Array.isArray(stages) || !stages.length) {
        throw fail(`needs a "stage", or "stages" as a list of at least one: the ${choices}`);
    }
    for (const stage of stages) {
        if (typeof stage !== 'string' || !servable.includes(stage)) {
            throw fail(`has the stage ${JSON.stringify(stage)}, which is not one of the ${choices}`);
        }
    }
    if (new Set(stages).size !== stages.length) {
        throw fail('names a stage twice in "stages"');
    }
    if (stages.length > 1 && stages.includes(EXAMINATION)) {
        throw fail(`combines "${EXAMINATION}" with other stages: its queue is per doctor, so a station serves it alone `
            + '(ADR 0018)');
    }

    return stages as string[];
}

/**
 * Reads the centers, their stations and each station's lounge from a JSON file (ADR 0011):
 * `{ "centers": [ { "id", "stations": [ { "id", "stage", "lounge" } ] } ] }`. There is one center for now. A station
 * that serves several stages names `"stages": [ ... ]` instead of `"stage"` (ADR 0018).
 *
 * @param {string|undefined} file - The file; unset for none.
 * @returns {ILayout}
 * @throws {Error} When the file is malformed, or in the format of station rooms.
 */
export function loadLayout(file: string | undefined): ILayout {
    if (!file) {
        return { centers: [] };
    }

    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
        centers?: unknown; lounges?: unknown; stations?: unknown; videos?: unknown;
    };
    const fail = (why: string) => new Error(`COORDINATOR_ROOMS_FILE: ${why}`);

    if (raw.stations !== undefined || raw.lounges !== undefined) {
        throw fail('top-level "stations" and "lounges" are station rooms, which are gone: patients stay in their own '
            + 'room and a station is a team with its own lounge (ADR 0011). Write { "centers": [ { "id", "stations": '
            + '[ { "id", "stage", "lounge" } ] } ] }');
    }

    if (!Array.isArray(raw.centers) || raw.centers.length !== 1) {
        throw fail('needs "centers" with exactly one center');
    }

    const text = (value: unknown) => typeof value === 'string' && value.trim() !== '';
    const lounges: string[] = [];
    const ids: string[] = [];

    // A HIS clinic code says which clinic an appointment's encounter is at, so it may name one clinic only (ADR 0019).
    const hisCodes = new Set<string>();

    const centers = (raw.centers as IRawCenter[]).map(center => {
        if (!text(center.id)) {
            throw fail('every center needs an "id"');
        }
        if (!Array.isArray(center.stations)) {
            throw fail(`center "${center.id}" needs "stations"`);
        }

        const pathways = loadPathways(center.pathways, fail);
        const offered = pathwaysOf({ id: center.id as string, pathways, stations: [] });
        const known = new Set(offered.flatMap(p => p.stages.map(s => s.id)));

        if (center.clinics !== undefined && !Array.isArray(center.clinics)) {
            throw fail(`center "${center.id}": "clinics" must be a list`);
        }
        for (const clinic of center.clinics ?? []) {
            if (!text(clinic.id)) {
                throw fail('every clinic needs an "id"');
            }
            if (clinic.name !== undefined && !text(clinic.name)) {
                throw fail(`clinic "${clinic.id}": "name" must be a text`);
            }
            if (clinic.hisCodes !== undefined
                    && (!Array.isArray(clinic.hisCodes) || !clinic.hisCodes.every(code => text(code)))) {
                throw fail(`clinic "${clinic.id}": "hisCodes" must be a list of HIS clinic codes`);
            }
            for (const code of clinic.hisCodes ?? []) {
                if (hisCodes.has(code)) {
                    throw fail(`the HIS clinic code "${code}" is in two clinics`);
                }
                hisCodes.add(code);
            }
        }
        for (const [ what, id ] of [ [ `center "${center.id}"`, center.pathway ],
            ...(center.clinics ?? []).map(c => [ `clinic "${c.id}"`, c.pathway ]) ]) {
            if (id !== undefined && !offered.some(p => p.id === id)) {
                throw fail(`${what} follows the pathway "${id}", which is not in the center's "pathways"`);
            }
        }

        const servable = [ ...known ].filter(k => k !== WAITING && k !== DONE);
        const stations = (center.stations as IRawStation[]).map(s => {
            if (!text(s.id) || !text(s.lounge)) {
                throw fail('every station needs an "id" and a "lounge"');
            }

            const station: IStation = {
                id: s.id as string,
                lounge: s.lounge as string,
                stages: stationStages(s, servable, why => fail(`station "${s.id}" ${why}`))
            };

            if (ids.includes(station.id)) {
                throw fail(`two stations are "${station.id}"`);
            }
            if (lounges.some(l => sameRoom(l, station.lounge))) {
                throw fail(`two stations have the lounge "${station.lounge}"`);
            }
            ids.push(station.id);
            lounges.push(station.lounge);

            return station;
        });

        return {
            id: center.id as string,
            stations,
            ...center.clinics ? { clinics: center.clinics } : {},
            ...center.pathway === undefined ? {} : { pathway: center.pathway },
            ...pathways ? { pathways } : {}
        };
    });

    const videos = loadVideos(raw.videos, fail);
    const videoIds = new Set((videos ?? []).map(v => v.id));

    for (const center of centers) {
        for (const pathway of center.pathways ?? []) {
            for (const stage of pathway.stages) {
                if (stage.defaultVideo !== undefined && !videoIds.has(stage.defaultVideo)) {
                    throw fail(`stage "${stage.id}" of pathway "${pathway.id}" has the default video `
                        + `"${stage.defaultVideo}", which is not in the "videos" catalogue`);
                }
            }
        }
    }
    const questionnaires = loadQuestionnaires((raw as { questionnaires?: unknown; }).questionnaires, fail);

    return { centers, ...questionnaires ? { questionnaires } : {}, ...videos ? { videos } : {} };
}

/**
 * Checks a time zone.
 *
 * @param {string|undefined} zone - An IANA time zone; unset for UTC.
 * @returns {string}
 * @throws {Error} When it is not a time zone.
 */
export function loadTimeZone(zone: string | undefined): string {
    const timeZone = zone || 'UTC';

    try {
        new Intl.DateTimeFormat('en-US', { timeZone });
    } catch {
        throw new Error(`COORDINATOR_TIME_ZONE must be an IANA time zone, got "${timeZone}"`);
    }

    return timeZone;
}
