/**
 * The coordinator service: runs the API.
 */
import type { Server } from 'node:http';

import { createApi } from './api.ts';
import { loadConfig, sessionConfig } from './config.ts';
import { CoordinatorService } from './coordinatorService.ts';
import { HisAppointments, HisDayAppointments } from './his.ts';
import { log } from './log.ts';
import { openStore } from './openStore.ts';
import { Prosody } from './prosody.ts';
import { RecorderBot } from './recorderBot.ts';
import { keyLookup } from './screenAuth.ts';
import { createStandbyApi, waitUntilActive, watchActive } from './standby.ts';
import type { IStore } from './store.ts';
import { VideoPlayer } from './videoPlayer.ts';
import { HEARTBEAT_MS, WorkerRegistry } from './workerRegistry.ts';
import { RecorderBotPool, VideoPlayerPool } from './workers.ts';

let config: ReturnType<typeof loadConfig>;

try {
    config = loadConfig();
} catch (error) {
    log.error('refusing to start: the settings are wrong', { reason: (error as Error).message });
    process.exit(1);
}

let store: IStore;

try {
    store = openStore(config);
} catch (error) {
    // The database cannot be reached, or its schema cannot be brought up to date: there is no state to decide from.
    log.error('refusing to start: cannot open the store', { reason: (error as Error).message });
    process.exit(1);
}

// One instance is active at a time. Another waits as standby, with no state in memory, and takes over when the
// active one is gone, reading what it wrote (ADR 0015).
let standbyApi: Server | undefined;
const standbySignal = () => {
    store.close();
    process.exit(0);
};

process.on('SIGTERM', standbySignal);
process.on('SIGINT', standbySignal);
await waitUntilActive(store, {
    onStandby: () => {
        log.info('standby: another instance is active', { port: config.apiPort });
        standbyApi = createStandbyApi(config.apiSecret);
        standbyApi.listen(config.apiPort);
    }
});
process.off('SIGTERM', standbySignal);
process.off('SIGINT', standbySignal);
if (standbyApi) {
    const standby = standbyApi;

    await new Promise<void>(resolve => {
        standby.close(() => resolve());
        standby.closeAllConnections();
    });
}
log.info('active: holding the coordinator lock');

// With a list of worker secrets, the workers are the ones that send heartbeats; else a fixed list (ADR 0014).
const registry = config.workerSecretsFile
    ? new WorkerRegistry({ file: config.workerSecretsFile, playTimeoutMs: config.videoPlayer?.playTimeoutMs })
    : undefined;
let service: CoordinatorService;

// Just after a start the heartbeats have not told of the workers yet: work waits for them a heartbeat period, rather
// than being refused (ADR 0014).
const waitForWorkers = { waitForWorkersUntil: registry ? Date.now() + HEARTBEAT_MS + 1_000 : 0 };

try {
    service = new CoordinatorService({
        appointments: config.his && new HisAppointments(config.his),
        auditKey: config.auditKey,
        dayAppointments: config.hisTelemed && new HisDayAppointments(config.hisTelemed),
        lostRecorderBots: registry && (claimed => registry.lostRecorderBots(claimed)),
        prosody: new Prosody({ ...config.signingKey, url: config.prosodyUrl }),
        recorderBot: new RecorderBotPool(registry
            ? () => registry.recorderBots()
            : config.recorderBots.map(w => new RecorderBot(w.url, w.secret, w.id)), waitForWorkers),
        retentionMs: config.retentionMs,
        retentionSweepMs: config.retentionSweepMs,
        roleMarkers: config.roleMarkers,
        signingKey: config.signingKey,
        store,
        timeZone: config.timeZone,
        token: config.token,
        videoBaseUrl: config.videoPlayer?.baseUrl,
        videoPlayer: config.videoPlayer && new VideoPlayerPool(registry
            ? () => registry.videoPlayers()
            : config.videoPlayer.workers.map(
                w => new VideoPlayer(w.url, w.secret, { id: w.id, playTimeoutMs: config.videoPlayer!.playTimeoutMs })),
            waitForWorkers)
    });
} catch (error) {
    // The configuration does not fit the encounters that are open: say which stage, and do not start (ADR 0013).
    log.error('refusing to start', { reason: (error as Error).message });
    store.close();
    process.exit(1);
}

service.resume().catch(error => log.error('could not resume the moves', { error: (error as Error).name }));
service.startDayEnds();
service.startRetention();
if (registry) {
    service.startTakeover();
}
// Notes how long patients have waited in no queue, and, with the HIS, starts the encounters of their appointments.
// Only the active instance does: a standby has no service, so it never reads the HIS (ADR 0019).
service.startWaitingWatch();
// With the script for them, keeps a copy of the day's telemed appointments (ADR 0026), for the active instance too.
if (config.hisTelemed) {
    service.startTelemedReads(config.hisTelemed.everyMs);
}
const issuer = config.screen && {
    acceptedAudiences: config.screen.acceptedAudiences,
    acceptedIssuers: config.screen.acceptedIssuers,
    keyFor: keyLookup(config.screen.keys)
};
const api = createApi({
    // The image's build, which the night pipeline checks in the health check (ADR 0025).
    build: process.env.COORDINATOR_BUILD?.trim(),
    holdsLock: () => store.holdsActive(),
    pipelineSecret: config.pipelineSecret,
    screen: issuer && config.screen && { ...issuer, marker: config.screen.marker },

    // A patient's page sends the survey with the patient's token, from the same issuer as the coordinators'.
    survey: issuer && config.roleMarkers.patient && { ...issuer, marker: config.roleMarkers.patient },
    secret: config.apiSecret,
    service,

    // Both ways in to the screen end in a session token naming a role (ADR 0031).
    sessions: (config.sso || config.screen) && { ...sessionConfig(process.env, config.apiSecret), accounts: store },

    // Coordinators sign in through AuthMedPSU, if it is set, and only those with an account (ADR 0022).
    sso: config.sso && { ...config.sso, accounts: store },

    // Staff act with their own token from the same issuer, which carries the staff marker.
    staff: issuer && config.roleMarkers.staff && { ...issuer, marker: config.roleMarkers.staff },
    workers: registry
});

api.listen(config.apiPort, () => log.info('API listening', { port: config.apiPort }));

// Without the lock another instance may be active: stop, and the supervisor starts this one again as standby.
const lockWatch = watchActive(store, {
    onLost: () => {
        log.error('lost the active place: stopping');
        service.stop();
        process.exit(1);
    }
});

/**
 * Stops the API, then exits.
 *
 * @param {string} signal - The signal received.
 * @returns {void}
 */
function shutdown(signal: string) {
    log.info('shutting down', { signal });
    clearInterval(lockWatch);
    service.stop();
    api.close(() => {
        store.close();
        process.exit(0);
    });
    api.closeAllConnections();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
