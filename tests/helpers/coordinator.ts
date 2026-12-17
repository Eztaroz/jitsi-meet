import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';

import type { Participant } from './Participant';
import { config } from './TestsConfig';
import { expectations } from './expectations';
import { identityUnavailableReason } from './recorderBot';

/**
 * Helpers for the specs/coordinator tests, which drive the coordinator service (coordinator/) through its API and
 * observe the conferences from ordinary participants. The deployment is the recorder bot's JWT variant, so every
 * participant needs a token.
 */

// The service is reached through the web server's TLS (ADR 0008), which the test deployment gives a self-signed
// certificate. Node's fetch needs the same leniency as the browsers (ALLOW_INSECURE_CERTS) for this.
if (process.env.ALLOW_INSECURE_CERTS === 'true' && config.coordinator.apiUrl?.startsWith('https:')) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
}

/** An encounter as the API reports it. */
export interface IEncounter {
    history?: Array<{ at: string; stage: string; }>;
    hn?: string;
    id: string;
    stage: string;
    startedAt: string;
}

/**
 * Returns why the coordinator tests cannot run here, or undefined when they can.
 *
 * @returns {string|undefined}
 */
export function coordinatorUnavailableReason(): string | undefined {
    if (!expectations.recorderBot.verifiedIdentities) {
        return 'the coordinator needs the JWT variant of the test deployment';
    }
    if (!config.coordinator.apiUrl || !config.coordinator.apiSecret) {
        return 'COORDINATOR_API_URL and COORDINATOR_API_SECRET are not set';
    }

    // The tests build tokens and look at the recorder bot's hidden participant.
    return identityUnavailableReason();
}

/**
 * Calls the coordinator API, through the web server's proxy.
 *
 * @param {string} route - The path, starting with "/".
 * @param {RequestInit} init - Request options.
 * @param {string|undefined} secret - The bearer secret; the right one by default. Pass '' to send none.
 * @returns {Promise<Response>}
 */
export function callCoordinator(route: string, init: RequestInit = {}, secret = config.coordinator.apiSecret): Promise<Response> {
    return fetch(`${config.coordinator.apiUrl}${route}`, {
        ...init,
        headers: {
            ...secret ? { 'Authorization': `Bearer ${secret}` } : {},
            'Content-Type': 'application/json'
        }
    });
}

/**
 * Asks the coordinator service to start an encounter, and returns its answer whatever it is.
 *
 * @param {string} hn - The patient's HN.
 * @param {Object} where - The clinic of the encounter, if it has one.
 * @returns {Promise<Object>} The HTTP status and the body.
 */
export async function postEncounter(hn: string, where: { clinic?: string; } = {}): Promise<{ body: IEncounter; status: number; }> {
    const response = await callCoordinator('/encounters', { body: JSON.stringify({ hn, ...where }), method: 'POST' });

    return { body: await response.json() as IEncounter, status: response.status };
}

/**
 * Reads an encounter.
 *
 * @param {string} id - Its opaque id.
 * @returns {Promise<Object>} The HTTP status and the body.
 */
export async function getEncounter(id: string): Promise<{ body: IEncounter; status: number; }> {
    const response = await callCoordinator(`/encounters/${id}`);

    return { body: await response.json() as IEncounter, status: response.status };
}

/** A health questionnaire sent to a patient, as the API reports it. */
export interface ISentQuestionnaire {
    answers?: number[];
    closedAt?: string;
    id: string;
    questionnaire: string;
    title: string;
}

/**
 * Sends a health questionnaire of the configured catalogue to the patient of an encounter.
 *
 * @param {string} encounterId - The encounter.
 * @param {string} questionnaire - The questionnaire's id in the catalogue.
 * @returns {Promise<Object>} The HTTP status and the body.
 */
export async function postQuestionnaire(encounterId: string, questionnaire: string): Promise<{ body: { id?: string; }; status: number; }> {
    const response = await callCoordinator(`/encounters/${encounterId}/questionnaires`,
        { body: JSON.stringify({ questionnaire }), method: 'POST' });

    return { body: await response.json() as { id?: string; }, status: response.status };
}

/**
 * Reads the health questionnaires sent during an encounter, with their answers.
 *
 * @param {string} encounterId - The encounter.
 * @returns {Promise<ISentQuestionnaire[]>}
 */
export async function getQuestionnaires(encounterId: string): Promise<ISentQuestionnaire[]> {
    const response = await callCoordinator(`/encounters/${encounterId}/questionnaires`);

    return (await response.json() as { questionnaires: ISentQuestionnaire[]; }).questionnaires;
}

/** A room as the API reports it. */
export interface IRoom {
    kind: 'lounge' | 'patient';
    name: string;
    occupants: {
        displayName?: string;
        endpointId: string;
        identity?: { id?: string; name?: string; };
        role: 'hidden' | 'patient' | 'staff' | 'unknown' | 'video_player';

        /** For staff, their station (ADR 0011). */
        station?: string;
    }[];
    open: boolean;

    /** For a lounge, its station's stages (ADR 0018). */
    stages?: string[];

    /** For a lounge, its station. */
    station?: string;
}

/**
 * Reads the open rooms.
 *
 * @returns {Promise<IRoom[]>}
 */
export async function getRooms(): Promise<IRoom[]> {
    const response = await callCoordinator('/rooms');

    if (!response.ok) {
        throw new Error(`GET /rooms failed with ${response.status}`);
    }

    return (await response.json() as { rooms: IRoom[]; }).rooms;
}

/**
 * Waits until the open rooms satisfy a condition.
 *
 * @param {Function} predicate - Receives the room of the patient's HN, if it is open.
 * @param {string} hn - The patient's HN.
 * @param {string} description - What is awaited, for the failure message.
 * @param {number} timeout - How long to wait, in milliseconds.
 * @returns {Promise<IRoom|undefined>} The room at that moment.
 */
export async function waitForRoom(
        predicate: (room?: IRoom) => boolean, hn: string, description: string, timeout = 30_000): Promise<IRoom | undefined> {
    const deadline = Date.now() + timeout;
    let seen: IRoom[] = [];

    for (;;) {
        seen = await getRooms();

        const room = seen.find(r => r.name === hn.toLowerCase());

        if (predicate(room)) {
            return room;
        }
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${description}; the rooms were ${JSON.stringify(seen)}`);
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}

/** A move as the API reports it. */
export interface IMove {
    id: string;
    reason?: string;
    state: 'cancelled' | 'counting_down' | 'done' | 'failed' | 'preparing' | 'refused';
}

/**
 * Asks the coordinator service to move a participant, and returns its answer whatever it is.
 *
 * @param {string} fromRoom - The room the participant is in, by the name the rooms API gives it.
 * @param {string} endpointId - The participant's endpoint id.
 * @param {string} toRoom - The destination room.
 * @returns {Promise<Object>} The HTTP status and the body.
 */
export async function postMove(fromRoom: string, endpointId: string, toRoom: string): Promise<{ body: IMove; status: number; }> {
    const response = await callCoordinator('/moves', {
        body: JSON.stringify({ from: { endpointId, room: fromRoom }, to: { room: toRoom } }),
        method: 'POST'
    });

    return { body: await response.json() as IMove, status: response.status };
}

/**
 * Waits until a move reaches a state.
 *
 * @param {string} id - The move's id.
 * @param {string} state - The state.
 * @param {number} timeout - How long to wait, in milliseconds.
 * @returns {Promise<IMove>}
 */
export async function waitForMove(id: string, state: IMove['state'], timeout = 60_000): Promise<IMove> {
    const deadline = Date.now() + timeout;

    for (;;) {
        const move = await (await callCoordinator(`/moves/${id}`)).json() as IMove;

        if (move.state === state) {
            return move;
        }
        if (Date.now() > deadline) {
            throw new Error(`the move was ${move.state}${move.reason ? ` (${move.reason})` : ''}, not ${state}`);
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}

/** One place in a stage's queue as the API reports it. */
export interface IQueueEntry {
    encounterId: string;
    hn?: string;
    suggested: boolean;
    waitedSeconds: number;
}

/**
 * Reads the queues of the stages.
 *
 * @returns {Promise<Record<string, IQueueEntry[]>>}
 */
export async function getQueues(): Promise<Record<string, IQueueEntry[]>> {
    return (await (await callCoordinator('/queues')).json() as { queues: Record<string, IQueueEntry[]>; }).queues;
}

/**
 * Puts an encounter in a stage.
 *
 * @param {string} id - The encounter's id.
 * @param {string} stage - The stage.
 * @returns {Promise<Object>} The HTTP status and the body.
 */
export async function postStage(id: string, stage: string): Promise<{ body: IEncounter & { history?: Array<{ stage: string; }>; }; status: number; }> {
    const response = await callCoordinator(`/encounters/${id}/stage`, { body: JSON.stringify({ stage }), method: 'POST' });

    return { body: await response.json(), status: response.status };
}

/** Examination's queue split by doctor, as the API reports it. */
export interface IExaminationQueues {
    doctors: Record<string, IQueueEntry[]>;
    unassigned: IQueueEntry[];
}

/**
 * Reads examination's queue split by doctor.
 *
 * @returns {Promise<IExaminationQueues>}
 */
export async function getExamination(): Promise<IExaminationQueues> {
    return (await (await callCoordinator('/queues')).json() as { examination: IExaminationQueues; }).examination;
}

/**
 * Sets, changes or takes away an encounter's doctor, as the hospital's system does.
 *
 * @param {string} id - The encounter's id.
 * @param {string|null} doctor - A staff member's verified identity id; null takes the doctor away.
 * @returns {Promise<Object>} The HTTP status and the body.
 */
export async function postDoctor(id: string, doctor: string | null): Promise<{ body: IEncounter & { doctor?: string; }; status: number; }> {
    const response = await callCoordinator(`/encounters/${id}/doctor`, { body: JSON.stringify({ doctor }), method: 'POST' });

    return { body: await response.json(), status: response.status };
}

/**
 * Restarts the coordinator service's container and waits until its API answers.
 *
 * @returns {Promise<void>}
 */
export async function restartCoordinator(): Promise<void> {
    execFileSync('docker', [ 'restart', config.coordinator.container ?? '' ], { stdio: 'pipe' });
    await waitForCoordinator();
}

/**
 * Returns the address of the coordinator screen.
 *
 * @returns {string}
 */
export function screenUrl(): string {
    return `${config.coordinator.apiUrl}/screen`;
}

/**
 * The address of the admin page.
 *
 * @returns {string}
 */
export function adminUrl(): string {
    return `${config.coordinator.apiUrl}/admin`;
}

/**
 * Shows one of the screen's two views to a coordinator who has signed in: what the other holds cannot be seen or used.
 *
 * @param {Participant} screen - The browser the screen is open in.
 * @param {string} view - Which view.
 * @returns {Promise<void>}
 */
export async function showScreenView(screen: Participant, view: 'queue' | 'rooms'): Promise<void> {
    await (await screen.driver.$(`#views button[data-view="${view}"]`)).click();
}

/**
 * Opens an encounter's panel on the screen by clicking its card.
 *
 * @param {Participant} screen - The browser the screen is open in, showing the queue.
 * @param {string} encounterId - The encounter.
 * @returns {Promise<void>}
 */
export async function openEncounterPanel(screen: Participant, encounterId: string): Promise<void> {
    // The card's place number: a part of the card that is no button of its own.
    const card = await screen.driver.$(`.queue-entry[data-encounter="${encounterId}"] .position`);

    await card.waitForExist({ timeout: 15_000, timeoutMsg: 'the encounter has no card' });
    await card.click();
    await (await screen.driver.$('.sheet')).waitForDisplayed({ timeout: 10_000 });
}

/**
 * Clicks something in the open panel, once it is there to be clicked.
 *
 * @param {Participant} screen - The browser the screen is open in.
 * @param {string} selector - What, within the panel.
 * @returns {Promise<void>}
 */
export async function clickInPanel(screen: Participant, selector: string): Promise<void> {
    const target = await screen.driver.$(`.sheet ${selector}`);

    await target.waitForClickable({ timeout: 10_000, timeoutMsg: `the panel offers no ${selector}` });
    await target.click();
}

/** An audit entry as the API reports it. */
export interface IAuditEntry {
    action?: 'choose' | 'play' | 'stop' | 'switch';
    at: string;
    destination?: string;
    doctor?: string;
    encounterId?: string;
    from?: string;
    issuer: string;
    kind: 'call_next' | 'consultation_unrecorded' | 'doctor' | 'move' | 'questionnaire_sent' | 'reopen' | 'role' | 'stage' | 'video';
    outcome: string;
    participantId?: string;
    previousDoctor?: string;
    questionnaire?: string;
    reason?: string;
    role?: string;
    source?: string;
    to?: string;
    video?: string;
}

/**
 * Reads the newest audit entries.
 *
 * @param {number} limit - How many.
 * @returns {Promise<IAuditEntry[]>}
 */
export async function getAudit(limit = 200): Promise<IAuditEntry[]> {
    return (await (await callCoordinator(`/audit?limit=${limit}`)).json() as { entries: IAuditEntry[]; }).entries;
}

/**
 * Stops the service, writes an old encounter and old and recent audit entries straight into its database, and starts
 * it again: its retention sweep then has something to delete, and something to leave.
 *
 * @param {Object} seed - What to write.
 * @param {string} seed.encounterId - The id of the old encounter.
 * @param {string} seed.oldParticipant - The participant of the old audit entry.
 * @param {string} seed.recentParticipant - The participant of the recent audit entry.
 * @returns {Promise<void>}
 */
export async function seedOldData(seed: { encounterId: string; oldParticipant: string; recentParticipant: string; }): Promise<void> {
    const container = config.coordinator.container ?? '';
    const volume = execFileSync('docker', [ 'inspect', '-f',
        '{{range .Mounts}}{{if eq .Destination "/var/lib/coordinator"}}{{.Name}}{{end}}{{end}}', container ], { encoding: 'utf8' }).trim();
    const script = `
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync('/var/lib/coordinator/coordinator.sqlite');
        const old = new Date(Date.now() - 100 * 86400000).toISOString();
        const recent = new Date(Date.now() - 86400000).toISOString();
        const seed = ${JSON.stringify(seed)};
        db.prepare('INSERT INTO encounters (id, hn, stage, started_at, stage_started_at, history) VALUES (?, ?, ?, ?, ?, ?)')
            .run(seed.encounterId, 'OLD-PATIENT', 'waiting', old, old, JSON.stringify([ { at: old, stage: 'waiting' } ]));
        for (const [ at, participantId ] of [ [ old, seed.oldParticipant ], [ recent, seed.recentParticipant ] ]) {
            db.prepare('INSERT INTO audit (at, entry) VALUES (?, ?)').run(at, JSON.stringify(
                { at, issuer: 'system', kind: 'move', outcome: 'done', participantId }));
        }
        db.close();`;

    execFileSync('docker', [ 'stop', container ], { stdio: 'pipe' });
    execFileSync('docker', [ 'run', '--rm', '--user', 'node', '--entrypoint', 'node', '-v', `${volume}:/var/lib/coordinator`,
        'coordinator:local', '--disable-warning=ExperimentalWarning', '-e', script ], { stdio: 'pipe' });
    execFileSync('docker', [ 'start', container ], { stdio: 'pipe' });
    await waitForCoordinator();
}

/**
 * Waits until the coordinator service's API answers.
 *
 * @returns {Promise<void>}
 */
async function waitForCoordinator(): Promise<void> {
    const deadline = Date.now() + 30_000;

    while (Date.now() < deadline) {
        try {
            if ((await callCoordinator('/health')).ok) {
                return;
            }
        } catch {
            // Not up yet.
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error('the coordinator service did not come back');
}

/**
 * Returns the service's log lines since a time.
 *
 * @param {Date} since - From when.
 * @returns {string}
 */
export function coordinatorLogs(since: Date): string {
    return execFileSync('docker', [ 'logs', '--since', since.toISOString(), config.coordinator.container ?? '' ],
        { encoding: 'utf8', stdio: [ 'ignore', 'pipe', 'pipe' ] });
}

/**
 * Runs a step, and when it fails adds to the failure how long it ran and the service's log since it began.
 *
 * @param {() => Promise<T>} step - The step.
 * @returns {Promise<T>}
 */
export async function withServiceLog<T>(step: () => Promise<T>): Promise<T> {
    const since = new Date();

    try {
        return await step();
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        let logs: string;

        try {
            logs = coordinatorLogs(since);
        } catch {
            logs = '(the service log could not be read)';
        }

        throw new Error(`${message}\nFailed after ${Date.now() - since.getTime()} ms. Service log since the step began:\n${logs}`,
            { cause: error });
    }
}

/**
 * Runs the accounts command line in the coordinator service's container, as an operator would on the host (ADR 0030).
 *
 * @param {string[]} args - The command and its arguments, as `add 12345 Name`.
 * @returns {string} What it printed.
 */
export function accountsCommand(...args: string[]): string {
    return execFileSync('docker', [ 'exec', config.coordinator.container ?? '', 'node', '--disable-warning=ExperimentalWarning',
        'src/coordinatorAccountsMain.ts', ...args ], { encoding: 'utf8', stdio: 'pipe' });
}

/**
 * Runs a few lines of code against the service's own database, in its container: the admin page that grants roles is
 * its own spec's business, and the access migration only covers the accounts that exist at a release.
 *
 * @param {string} body - The code. It has `store`, and the settings it is given as `process.env`.
 * @param {Record<string, string>} env - The settings.
 * @returns {void}
 */
function inStore(body: string, env: Record<string, string>): void {
    const script = `
        import { mariaDbConfig } from './src/config.ts';
        import { buildLayout } from './src/layout.ts';
        import { layoutOfStored } from './src/layoutStorage.ts';
        import { MariaDbStore } from './src/mariadbStore.ts';
        import { allCentersAndStages } from './src/roles.ts';
        import { Store } from './src/store.ts';

        const store = process.env.COORDINATOR_MARIADB_HOST?.trim()
            ? new MariaDbStore(mariaDbConfig(process.env))
            : new Store(process.env.COORDINATOR_DATA_DIR?.trim() || '/var/lib/coordinator');

        try {
            ${body}
        } finally {
            store.close();
        }`;

    execFileSync('docker', [ 'exec', ...Object.entries(env).flatMap(([ key, value ]) => [ '-e', `${key}=${value}` ]),
        config.coordinator.container ?? '', 'node', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script ],
    { stdio: 'pipe' });
}

/**
 * Makes an account a coordinator account with one role, `All centers and stages` (the access migration's role), straight
 * in the service's database. An account that exists, and a role it holds, are left as they are.
 *
 * @param {string} id - The staff id, which the coordinator's token carries as `context.user.id`.
 * @param {string} [name] - The name to keep with the account.
 * @returns {string} The staff id, so that a token's claims can be written around the call.
 */
export function coordinatorWithRole(id: string, name?: string): string {
    inStore(`
            const role = allCentersAndStages(buildLayout(layoutOfStored(store.layout())));

            store.addCoordinatorAccount({ addedAt: new Date(), name: process.env.STAFF_NAME || undefined, staffId: process.env.STAFF_ID });
            store.addCoordinatorRole(role);
            store.grantRole(process.env.STAFF_ID, role.id);`, { STAFF_ID: id, STAFF_NAME: name ?? '' });

    return id;
}

/**
 * Gives an account one more role, made if it is not there, that covers what the layout does now.
 *
 * @param {string} id - The staff id.
 * @param {string} roleName - The role's name.
 * @returns {void}
 */
export function giveRole(id: string, roleName: string): void {
    inStore(`
            const everything = allCentersAndStages(buildLayout(layoutOfStored(store.layout())));
            const role = { ...everything, id: process.env.ROLE_NAME, name: process.env.ROLE_NAME };

            store.addCoordinatorRole(role);
            store.grantRole(process.env.STAFF_ID, role.id);`, { ROLE_NAME: roleName, STAFF_ID: id });
}

/**
 * Takes a role from an account, at once.
 *
 * @param {string} id - The staff id.
 * @param {string} roleId - The role's id, which is its name for a role `giveRole` made.
 * @returns {void}
 */
export function withdrawRole(id: string, roleId: string): void {
    inStore('store.revokeRole(process.env.STAFF_ID, process.env.ROLE_ID);', { ROLE_ID: roleId, STAFF_ID: id });
}

/**
 * Makes an account a coordinator account whose one role covers every center of the layout but only some stages, in
 * Viewing and Acting both, straight in the service's database: what lies in the other stages is outside the role.
 *
 * @param {string} id - The staff id, which the coordinator's token carries as `context.user.id`.
 * @param {string} roleId - The role's id and name.
 * @param {string[]} stages - The stage ids the role views, and acts on unless `acting` says otherwise.
 * @param {string[]} [acting] - The stage ids it acts on, within those it views; none for a role that only views.
 * @returns {string} The staff id, so that a token's claims can be written around the call.
 */
export function coordinatorWithStages(id: string, roleId: string, stages: string[], acting: string[] = stages): string {
    inStore(`
            const everything = allCentersAndStages(buildLayout(layoutOfStored(store.layout())));
            const shown = process.env.STAGES.split(',');
            const role = {
                acting: { centers: everything.acting.centers, stages: process.env.ACTING ? process.env.ACTING.split(',') : [] },
                id: process.env.ROLE_ID,
                name: process.env.ROLE_ID,
                viewing: { centers: everything.viewing.centers, stages: shown }
            };

            store.addCoordinatorAccount({ addedAt: new Date(), staffId: process.env.STAFF_ID });
            store.addCoordinatorRole(role);
            store.grantRole(process.env.STAFF_ID, role.id);`, { ACTING: acting.join(','), ROLE_ID: roleId, STAFF_ID: id, STAGES: stages.join(',') });

    return id;
}

/**
 * Tells whether the service offers the sign-in through AuthMedPSU: the admin page opens to its sessions alone.
 *
 * @returns {Promise<boolean>}
 */
export async function offersSso(): Promise<boolean> {
    return (await (await callCoordinator('/screen/sign-in', {}, '')).json() as { sso?: boolean; }).sso === true;
}

/**
 * Returns a session token such as the service gives a coordinator who signed in through AuthMedPSU, signed with the
 * service's session key: `COORDINATOR_SCREEN_SESSION_KEY`, or the key derived from the API secret.
 *
 * @param {string} id - The staff id.
 * @param {string} name - The name.
 * @returns {string}
 */
export function sessionTokenOf(id: string, name: string): string {
    const key = config.coordinator.sessionKey
        ?? createHmac('sha256', config.coordinator.apiSecret ?? '').update('coordinator screen session')
            .digest();
    const seconds = Math.floor(Date.now() / 1000);
    const input = `${Buffer.from(JSON.stringify({ alg: 'HS256', kid: 'coordinator-screen-session', typ: 'JWT' })).toString('base64url')}.${
        Buffer.from(JSON.stringify({ exp: seconds + 3600, iat: seconds, name, sub: id })).toString('base64url')}`;

    return `${input}.${createHmac('sha256', key).update(input)
        .digest('base64url')}`;
}
