import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { createApi } from '../src/api.ts';
import { CoordinatorService } from '../src/coordinatorService.ts';
import { signToken } from '../src/jwt.ts';
import type { Prosody } from '../src/prosody.ts';
import type { RecorderBot } from '../src/recorderBot.ts';
import { type ILayoutSource as ILayout } from '../src/layout.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import { Store } from '../src/store.ts';

import { newCoordinatorService } from './serviceOver.ts';

const pair = () => generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' }
});
const hospital = pair();
const own = pair();

const SECRET = 'system-secret';

const stagesOf = (...ids: string[]) => ids.map(id => ({ id, name: id.toUpperCase() }));

/** The `med` clinic follows the default pathway; `gyn` a short one. */
const LAYOUT: ILayout = {
    centers: [ {
        clinics: [ { id: 'med' }, { id: 'gyn', pathway: 'short' } ],
        id: 'c1',
        pathways: [ { id: 'short', stages: stagesOf('waiting', 'examination', 'done') } ],
        stations: []
    } ]
};

/** A moment of a day of November 2026 in Bangkok; today is the 26th. */
function at(time: string, day = 26): number {
    return Date.parse(`2026-11-${day}T${time}:00+07:00`);
}

interface IResult {
    body: any;
    status: number;
}

describe('reopening a done encounter', () => {
    let base: string;
    let server: Server;
    let service: CoordinatorService;
    let store: Store;

    beforeEach(() => {
        mock.timers.enable({ apis: [ 'Date' ], now: at('08:00') });
        store = new Store(mkdtempSync(join(tmpdir(), 'reopen-')));
        service = newCoordinatorService({
            auditKey: 'audit-key',
            layout: LAYOUT,
            prosody: { rooms: async () => ({ rooms: [] }), sendMove: async () => undefined } as unknown as Prosody,
            recorderBot: { recordRoom: async () => 'c-1' } as unknown as RecorderBot,
            retentionMs: 90 * 24 * 3600_000,
            retentionSweepMs: 3600_000,
            roleMarkers: {
                patient: parseRoleMarker('user.hospital_role=patient', 'X'),
                staff: parseRoleMarker('user.hospital_role=staff', 'X')
            },
            signingKey: { kid: 'k1', privateKey: own.privateKey },
            store,
            timeZone: 'Asia/Bangkok',
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
        });
        server = createApi({
            screen: {
                acceptedAudiences: [ 'jitsi' ],
                acceptedIssuers: [ 'chat' ],
                keyFor: async () => hospital.publicKey,
                marker: parseRoleMarker('user.hospital_role=coordinator', 'X') as never
            },
            secret: SECRET,
            service
        });

        return new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => {
            base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            resolve();
        }));
    });

    afterEach(() => {
        mock.timers.reset();
        service.stop();
        server.close();
        server.closeAllConnections();
        store.close();
    });

    /**
     * Calls the screen's API as a coordinator.
     *
     * @param {string} method - The HTTP method.
     * @param {string} path - The path under `/screen/api`.
     * @param {unknown} [body] - The JSON body.
     * @param {string} [who] - The coordinator's staff id.
     * @returns {Promise<IResult>}
     */
    async function screen(method: string, path: string, body?: unknown, who = 'coord-1'): Promise<IResult> {
        const now = Math.floor(Date.now() / 1000);
        const jwt = signToken({
            claims: {
                aud: 'jitsi',
                context: { user: { hospital_role: 'coordinator', id: who } },
                exp: now + 3600,
                iss: 'chat',
                nbf: now - 60,
                sub: 'meet.jitsi'
            },
            kid: 'hospital/key',
            privateKey: hospital.privateKey
        });
        const response = await fetch(`${base}/screen/api${path}`, {
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
            method
        });

        return { body: await response.json(), status: response.status };
    }

    /**
     * Calls the hospital system's API, which the shared secret opens.
     *
     * @param {string} method - The HTTP method.
     * @param {string} path - The path.
     * @param {unknown} [body] - The JSON body.
     * @returns {Promise<IResult>}
     */
    async function system(method: string, path: string, body?: unknown): Promise<IResult> {
        const response = await fetch(`${base}${path}`, {
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
            method
        });

        return { body: await response.json(), status: response.status };
    }

    /**
     * Starts an encounter and puts it through some stages, each at a moment.
     *
     * @param {string} hn - The HN.
     * @param {string} clinic - The clinic.
     * @param {[string, string][]} route - Pairs of the time and the stage to enter then.
     * @returns {Promise<string>} The encounter's id.
     */
    async function visit(hn: string, clinic: string, route: [ string, string ][]): Promise<string> {
        const { body } = await system('POST', '/encounters', { center: 'c1', clinic, hn });

        for (const [ time, stage ] of route) {
            mock.timers.setTime(at(time));
            assert.equal((await screen('POST', `/encounters/${body.id}/stage`, { stage })).status, 200);
        }

        return body.id;
    }

    /**
     * Reads one encounter's state.
     *
     * @param {string} id - The encounter.
     * @returns {Object}
     */
    function encounter(id: string) {
        const found = service.state.encounters.find(e => e.id === id);

        assert.ok(found);

        return found;
    }

    it('puts the encounter back in the stage before done at its old queue place, with its doctor, and its history without the done', async () => {
        const first = await visit('HN-1', 'med', [ [ '08:10', 'examination' ] ]);

        await visit('HN-2', 'med', [ [ '08:20', 'examination' ] ]);
        await screen('POST', `/encounters/${first}/doctor`, { doctor: 'dr-x' });
        mock.timers.setTime(at('08:50'));
        await screen('POST', `/encounters/${first}/stage`, { stage: 'done' });
        mock.timers.setTime(at('09:00'));

        const reopened = await screen('POST', `/encounters/${first}/reopen`);

        assert.equal(reopened.status, 200);
        assert.equal(reopened.body.id, first);
        assert.equal(reopened.body.stage, 'examination');
        assert.equal(reopened.body.doctor, 'dr-x');
        assert.equal(reopened.body.queuePosition, 1);
        assert.deepEqual(reopened.body.history.map((h: { stage: string; }) => h.stage), [ 'waiting', 'examination' ]);
        assert.equal(Date.parse(reopened.body.stageStartedAt), at('08:10'));
        assert.equal(encounter(first).doneBy, undefined);
        assert.deepEqual(encounter(first).videos, undefined);
    });

    it('counts the place among the encounters of the stage, longest-waiting first', async () => {
        const first = await visit('HN-1', 'med', [ [ '08:10', 'intake' ] ]);

        await visit('HN-2', 'med', [ [ '08:20', 'intake' ] ]);

        const third = await visit('HN-3', 'med', [ [ '08:30', 'intake' ] ]);

        await visit('HN-4', 'med', [ [ '08:40', 'intake' ] ]);
        mock.timers.setTime(at('08:50'));
        await screen('POST', `/encounters/${third}/stage`, { stage: 'done' });
        await screen('POST', `/encounters/${first}/stage`, { stage: 'billing' });

        assert.equal((await screen('POST', `/encounters/${third}/reopen`)).body.queuePosition, 2);
    });

    it('counts a reopened encounter\'s done once in today\'s figures when it is done again', async () => {
        const id = await visit('HN-1', 'med', [ [ '08:10', 'intake' ], [ '08:30', 'done' ] ]);

        mock.timers.setTime(at('09:00'));
        await screen('POST', `/encounters/${id}/reopen`);
        assert.equal((await screen('GET', '/today')).body.done, 0);
        mock.timers.setTime(at('09:30'));
        await screen('POST', `/encounters/${id}/stage`, { stage: 'done' });

        const figures = (await screen('GET', '/today')).body;

        assert.equal(figures.done, 1);
        assert.equal(figures.averageSeconds, 90 * 60);
    });

    it('sets doneBy to the coordinator, or to system, when an encounter is marked done, and clears it on reopening', async () => {
        const byCoordinator = await visit('HN-1', 'med', [ [ '08:10', 'intake' ], [ '08:30', 'done' ] ]);
        const bySystem = await visit('HN-2', 'med', []);

        mock.timers.setTime(at('08:40'));
        await system('POST', `/encounters/${bySystem}/stage`, { stage: 'done' });
        assert.equal(encounter(byCoordinator).doneBy, 'coord-1');
        assert.equal(encounter(bySystem).doneBy, 'system');

        await screen('POST', `/encounters/${byCoordinator}/reopen`);
        assert.equal('doneBy' in encounter(byCoordinator), false);
        assert.equal(encounter(bySystem).doneBy, 'system');
    });

    it('keeps doneBy across a restart', async () => {
        const id = await visit('HN-1', 'med', [ [ '08:10', 'intake' ], [ '08:30', 'done' ] ]);

        assert.equal(store.load().encounters.find(e => e.id === id)?.doneBy, 'coord-1');
    });

    it('lets the hospital\'s system reopen nothing: the route is the screen\'s own', async () => {
        const id = await visit('HN-1', 'med', [ [ '08:10', 'intake' ], [ '08:30', 'done' ] ]);

        assert.equal((await system('POST', `/encounters/${id}/reopen`)).status, 404);
        assert.equal(encounter(id).stage, 'done');
    });

    it('writes a reopen entry in the audit log with who, the encounter and the stage returned to', async () => {
        const id = await visit('HN-1', 'med', [ [ '08:10', 'intake' ], [ '08:30', 'done' ] ]);

        await screen('POST', `/encounters/${id}/reopen`, undefined, 'coord-2');

        const entry = store.audit(10).find(e => e.kind === 'reopen');

        assert.ok(entry);
        assert.equal(entry.issuer, 'coord-2');
        assert.equal(entry.encounterId, id);
        assert.equal(entry.to, 'intake');
        assert.equal(entry.outcome, 'ok');
    });

    describe('refuses, in order', () => {
        it('an unknown encounter: 404 unknown_encounter', async () => {
            const { body, status } = await screen('POST', '/encounters/nope/reopen');

            assert.equal(status, 404);
            assert.equal(body.error, 'unknown_encounter');
        });

        it('an open encounter: 409 not_done_today', async () => {
            const id = await visit('HN-1', 'med', [ [ '08:10', 'intake' ] ]);
            const { body, status } = await screen('POST', `/encounters/${id}/reopen`);

            assert.equal(status, 409);
            assert.equal(body.error, 'not_done_today');
        });

        it('an encounter closed unfinished at midnight: 409 not_done_today', async () => {
            const id = await visit('HN-1', 'med', [ [ '08:10', 'intake' ] ]);

            mock.timers.setTime(at('00:00', 27));
            service.startDayEnds();
            await (service as unknown as { _serial: (task: () => Promise<void>) => Promise<void>; })._serial(async () => {
                (service as unknown as { _commit: (state: unknown) => void; })._commit(
                    (await import('../src/rules.ts')).step(service.state, { at: new Date(), type: 'close_day' }).state);
            });
            assert.equal(encounter(id).unfinished, true);

            const { body, status } = await screen('POST', `/encounters/${id}/reopen`);

            assert.equal(status, 409);
            assert.equal(body.error, 'not_done_today');
        });

        it('an encounter done on an earlier day: 409 not_done_today', async () => {
            const id = await visit('HN-1', 'med', [ [ '08:10', 'intake' ], [ '08:30', 'done' ] ]);

            mock.timers.setTime(at('08:00', 27));

            const { body, status } = await screen('POST', `/encounters/${id}/reopen`);

            assert.equal(status, 409);
            assert.equal(body.error, 'not_done_today');
        });

        it('a patient who has another open encounter: 409 hn_has_open_encounter, naming its clinic, stage and id', async () => {
            const id = await visit('HN-1', 'med', [ [ '08:10', 'intake' ], [ '08:30', 'done' ] ]);
            const other = await visit('HN-1', 'gyn', [ [ '08:40', 'examination' ] ]);
            const { body, status } = await screen('POST', `/encounters/${id}/reopen`);

            assert.equal(status, 409);
            assert.deepEqual(body, { clinic: 'gyn', encounterId: other, error: 'hn_has_open_encounter', stage: 'examination' });
            assert.equal(encounter(id).stage, 'done');
        });

        it('a stage before done that has left the pathway: 409 stage_not_in_pathway', async () => {
            const id = await visit('HN-1', 'gyn', [ [ '08:10', 'examination' ], [ '08:30', 'done' ] ]);

            // The stage before done leaves the clinic's pathway.
            assert.equal(service.replaceLayout({
                centers: [ { ...LAYOUT.centers[0], pathways: [ { id: 'short', stages: stagesOf('waiting', 'done') } ] } ]
            }), undefined);

            const { body, status } = await screen('POST', `/encounters/${id}/reopen`);

            assert.equal(status, 409);
            assert.equal(body.error, 'stage_not_in_pathway');
        });

        it('checks the open encounter before the pathway', async () => {
            const id = await visit('HN-1', 'gyn', [ [ '08:10', 'examination' ], [ '08:30', 'done' ] ]);

            await visit('HN-1', 'med', []);
            assert.equal(service.replaceLayout({
                centers: [ { ...LAYOUT.centers[0], pathways: [ { id: 'short', stages: stagesOf('waiting', 'done') } ] } ]
            }), undefined);
            assert.equal((await screen('POST', `/encounters/${id}/reopen`)).body.error, 'hn_has_open_encounter');
        });

        it('audits a refusal as a reopen entry too', async () => {
            const id = await visit('HN-1', 'med', [ [ '08:10', 'intake' ] ]);

            await screen('POST', `/encounters/${id}/reopen`);

            const entry = store.audit(10).find(e => e.kind === 'reopen');

            assert.equal(entry?.outcome, 'refused');
            assert.equal(entry?.reason, 'not_done_today');
        });
    });

    describe('the state\'s done list', () => {
        it('lists today\'s done encounters newest first, with the stage before done, when, by whom and whether the patient is in their room', async () => {
            const first = await visit('HN-1', 'med', [ [ '08:10', 'intake' ], [ '08:30', 'done' ] ]);
            const second = await visit('HN-2', 'med', [ [ '08:15', 'examination' ] ]);

            mock.timers.setTime(at('08:45'));
            await system('POST', `/encounters/${second}/stage`, { stage: 'done' });
            await visit('HN-3', 'med', [ [ '08:20', 'intake' ] ]);

            // HN-1's patient is in their room.
            (service as unknown as { _opts: { prosody: unknown; }; })._opts.prosody = {
                rooms: async () => ({
                    rooms: [ {
                        name: 'HN-1',
                        occupants: [ { endpointId: 'p', identity: { id: 'patient-1' }, role: 'patient' } ]
                    } ]
                })
            };
            (service as unknown as { rooms: () => Promise<unknown[]>; }).rooms = async () => [
                { encounterId: first, kind: 'patient', name: 'HN-1', occupants: [ { endpointId: 'p', role: 'patient' } ] }
            ];

            const { done } = (await screen('GET', '/state')).body;

            assert.deepEqual(done.map((d: { encounterId: string; }) => d.encounterId), [ second, first ]);
            assert.equal(done[0].stageBefore, 'examination');
            assert.equal(done[0].doneBy, 'system');
            assert.equal(Date.parse(done[0].doneAt), at('08:45'));
            assert.equal(done[0].inRoom, false);
            assert.equal(done[1].stageBefore, 'intake');
            assert.equal(done[1].doneBy, 'coord-1');
            assert.equal(done[1].inRoom, true);
            assert.equal(done[1].hn, 'HN-1');
            assert.equal(done[1].clinic, 'med');
            assert.deepEqual(done[1].pathwayStages.slice(0, 2), [ 'waiting', 'registration' ]);
        });

        it('leaves out encounters done on an earlier day and ones closed unfinished', async () => {
            await visit('HN-1', 'med', [ [ '08:10', 'intake' ], [ '08:30', 'done' ] ]);
            mock.timers.setTime(at('08:00', 27));

            assert.deepEqual((await screen('GET', '/state')).body.done, []);
        });
    });
});
