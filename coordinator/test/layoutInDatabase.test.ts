import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadLayout } from '../src/config.ts';
import { CoordinatorService } from '../src/coordinatorService.ts';
import { buildLayout } from '../src/layout.ts';
import { layoutOfStored, storedLayoutOf } from '../src/layoutStorage.ts';
import type { Prosody } from '../src/prosody.ts';
import type { RecorderBot } from '../src/recorderBot.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import { LayoutAlreadySeededError, seedLayoutFromFile } from '../src/seedLayout.ts';
import { Store } from '../src/store.ts';

import { newCoordinatorService } from './serviceOver.ts';
import { backends } from './storeBackends.ts';

const SEED_COMMAND = fileURLToPath(new URL('../src/seedLayoutMain.ts', import.meta.url));
const databases = backends();

afterEach(() => databases[0].closeAll());

const ROOMS = {
    centers: [ {
        clinics: [ { hisCodes: [ 'A1' ], id: 'gyn', name: 'Gynecology', pathway: 'short' } ],
        id: 'c1',
        name: 'Heart center',
        pathway: 'short',
        pathways: [
            { id: 'short', name: 'Short', stages: [
                { id: 'waiting', name: 'Waiting' }, { defaultVideo: 'v1', id: 'examination', name: 'Doctor' },
                { id: 'done', name: 'Done' }
            ] },
            { id: 'long', stages: [
                { id: 'waiting', name: 'Queue' }, { id: 'lab', name: 'Lab' }, { id: 'examination', name: 'Doctor' }, { id: 'done', name: 'Done' }
            ] }
        ],
        stations: [
            { id: 'st-exam', lounge: 'lounge-exam', name: 'Room 1', stage: 'examination' },
            { id: 'st-lab', lounge: 'lounge-lab', stage: 'lab' }
        ]
    } ],
    questionnaires: [ { id: 'q1', questions: [ { choices: [ 'Yes', 'No' ], text: 'Smoke?' } ], title: 'Lifestyle' } ],
    videos: [ { file: 'videos/a.mp4', id: 'v1', title: 'Welcome' } ]
};

/**
 * Writes a rooms file.
 *
 * @param {unknown} content - Its JSON.
 * @returns {string} Its path.
 */
function roomsFile(content: unknown): string {
    const file = join(mkdtempSync(join(tmpdir(), 'seed-')), 'rooms.json');

    writeFileSync(file, JSON.stringify(content));

    return file;
}

/**
 * Starts a service over a store, without seeding anything.
 *
 * @param {Store} store - The store.
 * @returns {CoordinatorService}
 */
function startOver(store: Store): CoordinatorService {
    return new CoordinatorService({
        auditKey: 'audit-key',
        prosody: { rooms: async () => ({ rooms: [] }) } as unknown as Prosody,
        recorderBot: {} as unknown as RecorderBot,
        retentionMs: 90 * 24 * 3600_000,
        retentionSweepMs: 3600_000,
        roleMarkers: { patient: parseRoleMarker('user.hospital_role=patient', 'X') },
        signingKey: { kid: 'k1', privateKey: 'unused' },
        store,
        timeZone: 'Asia/Bangkok',
        token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
    });
}

for (const backend of databases) {
    describe(`the layout in ${backend.name}`, () => {
        it('holds no layout in a new database, and the service over it has no center', async () => {
            const store = (await backend.fresh())();

            assert.deepEqual(store.layout(), { parts: [], version: 0 });
            assert.deepEqual(layoutOfStored(store.layout()).centers, []);
        });

        it('keeps every part with its id, name and version, and reads it back whole', async () => {
            const store = (await backend.fresh())();
            const layout = loadLayout(roomsFile(ROOMS));

            store.saveLayout(storedLayoutOf(layout, 1));

            assert.equal(store.layout().version, 1);
            assert.deepEqual(layoutOfStored(store.layout()), layout);

            store.saveLayout(storedLayoutOf(layout, 2));
            assert.equal(store.layout().version, 2);
            assert.deepEqual(layoutOfStored(store.layout()), layout);
        });

        it('keeps a removed part with when and by whom, leaves it out of the layout, and never reuses its id', async () => {
            const store = (await backend.fresh())();
            const layout = loadLayout(roomsFile(ROOMS));
            const at = new Date('2030-01-01T08:00:00Z');
            const first = storedLayoutOf(layout, 1);

            store.saveLayout({
                parts: first.parts.map(p => p.kind === 'station' && p.id === 'st-lab' ? { ...p, removed: { at, by: 'admin-1' } } : p),
                version: 2
            });

            const stored = store.layout();

            assert.deepEqual(stored.parts.find(p => p.id === 'st-lab')?.removed, { at, by: 'admin-1' });
            assert.deepEqual(layoutOfStored(stored).centers[0].stations.map(s => s.id), [ 'st-exam' ]);

            // Saved again without it: the removed part is carried over.
            const next = storedLayoutOf(layoutOfStored(stored), 3, stored.parts);

            assert.ok(next.parts.some(p => p.id === 'st-lab' && p.removed));

            // A new part with its id is refused.
            const reused = { ...layoutOfStored(stored) };

            reused.centers = reused.centers.map(c => ({ ...c, stations: [ ...c.stations,
                { id: 'st-lab', lounge: 'lounge-other', stages: [ 'lab' ] } ] }));
            assert.throws(() => storedLayoutOf(reused, 3, stored.parts), /never used again/u);
        });

        it('saves all of the layout and its audit entries or none', async () => {
            const store = (await backend.fresh())();
            const stored = storedLayoutOf(loadLayout(roomsFile(ROOMS)), 1);
            const clash = { ...stored, parts: [ ...stored.parts, stored.parts[0] ] };

            assert.throws(() => store.saveLayout(clash, [ { at: new Date(), issuer: 'x', kind: 'layout', outcome: 'ok' } ]));
            assert.deepEqual(store.layout(), { parts: [], version: 0 });
            assert.equal(store.audit(10).length, 0);
        });

        it('is read by a service that starts later, as a standby does when it takes over', async () => {
            const open = await backend.fresh();
            const active = open();
            const standby = open();

            seedLayoutFromFile(active, roomsFile({ centers: [ { id: 'c1', stations: [] } ] }));

            const first = startOver(active as Store);

            assert.deepEqual(first.layout.centers.map(c => c.id), [ 'c1' ]);

            // The active instance's administrators changed the layout after the standby opened its database.
            const changed = buildLayout({ centers: [ { id: 'c1', name: 'First', stations: [] }, { id: 'c2', stations: [] } ] });

            active.saveLayout(storedLayoutOf(changed, 2, active.layout().parts));
            first.stop();

            const taken = startOver(standby as Store);

            assert.deepEqual(taken.layout.centers.map(c => [ c.id, c.name ]), [ [ 'c1', 'First' ], [ 'c2', undefined ] ]);
            taken.stop();
        });
    });
}

describe('seeding the layout from the rooms file', () => {
    let dir: string;
    const open = () => {
        dir = mkdtempSync(join(tmpdir(), 'seed-store-'));

        return new Store(dir);
    };

    it('gives a service the same layout as the file, with the default pathway written like any other', () => {
        const store = open();
        const seeded = seedLayoutFromFile(store, roomsFile(ROOMS));
        const service = startOver(store);
        const expected = buildLayout(loadLayout(roomsFile(ROOMS)));

        assert.deepEqual(seeded, { centers: 1, clashes: [ { ignored: 'Queue', kept: 'Waiting', stage: 'waiting', where: 'center c1, pathway long' } ],
            stages: seeded.stages, stations: 2, version: 1 });
        assert.equal(service.layout.centers[0].pathways?.some(p => p.id === 'default'), true);
        assert.deepEqual(service.layout.stages, expected.stages);
        assert.deepEqual(service.layout.centers.map(c => c.stations), expected.centers.map(c => c.stations));
        assert.deepEqual(service.layout.centers[0].pathways?.filter(p => p.id !== 'default'), expected.centers[0].pathways);
        assert.deepEqual(service.layout.questionnaires, expected.questionnaires);
        assert.deepEqual(service.layout.videos, expected.videos);
        service.stop();
    });

    it('is audited as seeded from the file', () => {
        const store = open();

        seedLayoutFromFile(store, roomsFile(ROOMS), new Date('2030-01-01T08:00:00Z'));

        const [ entry, ...rest ] = store.audit(10);

        assert.equal(rest.length, 0);
        assert.equal(entry.kind, 'layout');
        assert.equal(entry.action, 'seed');
        assert.equal(entry.issuer, 'command-line');
        assert.equal(entry.reason, 'seeded from the rooms file');
        assert.equal(entry.version, 1);
    });

    it('is refused when the database already holds a layout, and changes nothing', () => {
        const store = open();

        seedLayoutFromFile(store, roomsFile(ROOMS));

        const before = store.layout();

        assert.throws(() => seedLayoutFromFile(store, roomsFile({ centers: [ { id: 'other', stations: [] } ] })),
            LayoutAlreadySeededError);
        assert.deepEqual(store.layout(), before);
        assert.equal(store.audit(10).length, 1);
    });

    it('is refused for a file that breaks a rule, and changes nothing', () => {
        const store = open();
        const bad = { centers: [ { id: 'c1', pathways: [ { id: 'p', stages: [ { id: 'intake', name: 'I' }, { id: 'done', name: 'D' } ] } ], stations: [] } ] };

        assert.throws(() => seedLayoutFromFile(store, roomsFile(bad)), /waiting/u);
        assert.deepEqual(store.layout(), { parts: [], version: 0 });
    });

    it('runs as a command: seeds, says how, and refuses a second time with its own status', () => {
        const file = roomsFile(ROOMS);
        const dataDir = mkdtempSync(join(tmpdir(), 'seed-cmd-'));
        const run = () => spawnSync(process.execPath, [ '--disable-warning=ExperimentalWarning', SEED_COMMAND, file ],
            { encoding: 'utf8', env: { ...process.env, COORDINATOR_DATA_DIR: dataDir, COORDINATOR_MARIADB_HOST: '' } });
        const first = run();

        assert.equal(first.status, 0, first.stderr);
        assert.match(first.stdout, /The stage "waiting" has two names; "Waiting" is kept, "Queue"/u);
        assert.match(first.stdout, /Seeded 1 center\(s\), 2 station\(s\)/u);

        const second = run();

        assert.equal(second.status, 3);
        assert.match(second.stderr, /already holds a layout/u);

        const store = new Store(dataDir);

        assert.equal(store.layout().version, 1);
        assert.equal(store.audit(10).length, 1);
        store.close();
    });
});

describe('a service over a layout seeded in code', () => {
    it('reads it from the store', () => {
        const store = new Store(mkdtempSync(join(tmpdir(), 'seed-code-')));
        const service = newCoordinatorService({
            auditKey: 'audit-key',
            layout: { centers: [ { id: 'c1', stations: [] } ] },
            prosody: { rooms: async () => ({ rooms: [] }) } as unknown as Prosody,
            recorderBot: {} as unknown as RecorderBot,
            retentionMs: 1,
            retentionSweepMs: 3600_000,
            roleMarkers: {},
            signingKey: { kid: 'k1', privateKey: 'unused' },
            store,
            timeZone: 'UTC',
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
        });

        assert.deepEqual(service.layout.centers.map(c => c.id), [ 'c1' ]);
        service.stop();
    });
});
