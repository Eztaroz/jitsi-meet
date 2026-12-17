import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { loadLayout } from '../src/config.ts';
import { CoordinatorService } from '../src/coordinatorService.ts';
import { signToken } from '../src/jwt.ts';
import { type ILayoutSource, buildLayout, checkLayout } from '../src/layout.ts';
import type { Prosody } from '../src/prosody.ts';
import type { RecorderBot } from '../src/recorderBot.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import { createScreenRoutes } from '../src/screenRoutes.ts';
import { Store } from '../src/store.ts';

import { newCoordinatorService } from './serviceOver.ts';

const pair = () => generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' }
});
const hospital = pair();
const own = pair();

const stage = (id: string, name?: string) => ({ id, ...name === undefined ? {} : { name } });
const SOURCE: ILayoutSource = {
    centers: [ {
        id: 'c1',
        name: 'ศูนย์หัวใจ',
        pathways: [
            { id: 'short', name: 'ตรวจเร็ว', stages: [ stage('waiting', 'W'), stage('examination', 'Exam'), stage('done', 'D') ] },
            { id: 'long', stages: [ stage('waiting', 'Wait'), stage('lab', 'Lab'), stage('examination', 'Doctor'), stage('done', 'End') ] }
        ],
        stations: [
            { id: 'st-exam', lounge: 'lounge-exam', name: 'ห้องตรวจ 1', stages: [ 'examination' ] },
            { id: 'st-lab', lounge: 'lounge-lab', stages: [ 'lab' ] }
        ]
    } ]
};

interface INames {
    centers: { id: string; name: string; pathways: { id: string; name: string; }[]; stations: { id: string; name: string; }[]; }[];
    stages: { id: string; name: string; }[];
    teams: { id: string; name: string; }[];
}

describe('the names of the layout, through the coordinator screen\'s state', () => {
    let server: Server;
    let service: CoordinatorService;
    let store: Store;
    let state: () => Promise<INames>;

    /**
     * Starts a service over a layout, and the screen's routes over it.
     *
     * @param {ILayoutSource} layout - The layout.
     * @returns {Promise<void>}
     */
    async function open(layout: ILayoutSource): Promise<void> {
        store = new Store(mkdtempSync(join(tmpdir(), 'layout-names-')));
        service = newCoordinatorService({
            auditKey: 'audit-key',
            layout,
            prosody: { rooms: async () => ({ rooms: [] }), sendMove: async () => undefined } as unknown as Prosody,
            recorderBot: { recordRoom: async () => 'c-1' } as unknown as RecorderBot,
            retentionMs: 90 * 24 * 3600_000,
            retentionSweepMs: 3600_000,
            roleMarkers: { patient: parseRoleMarker('user.hospital_role=patient', 'X') },
            signingKey: { kid: 'k1', privateKey: own.privateKey },
            store,
            timeZone: 'Asia/Bangkok',
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
        });

        const handle = createScreenRoutes({
            act: async () => false,
            screen: {
                acceptedAudiences: [ 'jitsi' ],
                acceptedIssuers: [ 'chat' ],
                keyFor: async () => hospital.publicKey,
                marker: parseRoleMarker('user.hospital_role=coordinator', 'X') as never
            },
            service
        });
        const now = Math.floor(Date.now() / 1000);
        const jwt = signToken({
            claims: {
                aud: 'jitsi',
                context: { user: { hospital_role: 'coordinator', id: 'coord-1' } },
                exp: now + 3600,
                iss: 'chat',
                nbf: now - 60,
                sub: 'meet.jitsi'
            },
            kid: 'hospital/key',
            privateKey: hospital.privateKey
        });

        server = createServer((req, res) => {
            handle(req, res, req.headers.authorization?.replace('Bearer ', '')).catch(error => {
                res.writeHead(error.status ?? 500, { 'content-type': 'application/json' })
                    .end(JSON.stringify({ error: error.message }));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

        const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/screen/api`;

        state = async () => {
            const response = await fetch(`${api}/state`, { headers: { authorization: `Bearer ${jwt}` } });

            assert.equal(response.status, 200);

            return await response.json() as INames;
        };
    }

    afterEach(() => {
        server?.close();
        service?.stop();
        store?.close();
    });

    it('shows a center, its pathways and its stations by name, and by id where they have none', async () => {
        await open(SOURCE);

        const [ center ] = (await state()).centers;

        assert.equal(center.name, 'ศูนย์หัวใจ');
        assert.deepEqual(center.pathways.filter(p => p.id !== 'default'), [
            { id: 'short', name: 'ตรวจเร็ว' }, { id: 'long', name: 'long' }
        ]);
        assert.deepEqual(center.stations, [ { id: 'st-exam', name: 'ห้องตรวจ 1' }, { id: 'st-lab', name: 'st-lab' } ]);
    });

    it('names each station\'s team', async () => {
        await open(SOURCE);

        assert.deepEqual((await state()).teams.map(t => [ t.id, t.name ]), [ [ 'st-exam', 'ห้องตรวจ 1' ], [ 'st-lab', 'st-lab' ] ]);
    });

    it('gives a stage one name across pathways: the first to name it', async () => {
        await open(SOURCE);

        const names = Object.fromEntries((await state()).stages.map(s => [ s.id, s.name ]));

        assert.equal(names.examination, 'Exam');
        assert.equal(names.waiting, 'W');
        assert.equal(names.lab, 'Lab');
    });

    it('shows the names of a layout swapped in while the service runs', async () => {
        await open(SOURCE);

        const renamed: ILayoutSource = { ...SOURCE, centers: [ { ...SOURCE.centers[0], name: 'ศูนย์ใหม่' } ] };

        assert.equal(service.replaceLayout(renamed), undefined);
        assert.equal((await state()).centers[0].name, 'ศูนย์ใหม่');
    });

    it('keeps the layout it holds when a candidate breaks a rule, and says which', async () => {
        await open(SOURCE);

        const broken: ILayoutSource = {
            centers: [ { id: 'c1', pathways: [ { id: 'p', stages: [ stage('intake', 'I'), stage('done', 'D') ] } ], stations: [] } ]
        };
        const refusal = service.replaceLayout(broken);

        assert.equal(refusal?.rule, 'pathway_must_start_with_waiting');
        assert.equal((await state()).centers[0].name, 'ศูนย์หัวใจ');
    });
});

describe('the rooms file with a stage under two names', () => {
    it('loads with the first name, and logs the clash', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'layout-clash-')), 'rooms.json');

        writeFileSync(file, JSON.stringify({ centers: [ { id: 'c1', pathways: [
            { id: 'a', stages: [ stage('waiting', 'W'), stage('lab', 'Lab'), stage('done', 'D') ] },
            { id: 'b', stages: [ stage('waiting', 'W'), stage('lab', 'Laboratory'), stage('done', 'D') ] }
        ], stations: [] } ] }));

        const lines: string[] = [];
        const write = process.stdout.write.bind(process.stdout);

        process.stdout.write = ((chunk: string) => {
            lines.push(String(chunk));

            return true;
        }) as typeof process.stdout.write;

        let layout;

        try {
            layout = loadLayout(file);
        } finally {
            process.stdout.write = write;
        }

        assert.equal(layout.stages.find(s => s.id === 'lab')?.name, 'Lab');

        const clash = lines.map(l => JSON.parse(l)).find(l => l.stage === 'lab');

        assert.equal(clash.level, 'warn');
        assert.deepEqual([ clash.kept, clash.ignored ], [ 'Lab', 'Laboratory' ]);
    });
});

describe('the check of a layout in memory', () => {
    const layoutOf = (center: object) => buildLayout({ centers: [ { id: 'c1', stations: [], ...center } ] });

    it('passes a layout that keeps every rule', () => {
        assert.equal(checkLayout(buildLayout(SOURCE)), undefined);
        assert.equal(checkLayout(buildLayout({ centers: [] })), undefined);
    });

    it('names the rule a layout breaks, with the file\'s reason', () => {
        const cases: [ object, string, RegExp ][] = [
            [ { pathways: [ { id: 'p', stages: [ stage('intake', 'I'), stage('done', 'D') ] } ] }, 'pathway_must_start_with_waiting', /waiting/u ],
            [ { pathways: [ { id: 'p', stages: [ stage('waiting', 'W'), stage('intake', 'I') ] } ] }, 'pathway_must_end_with_done', /done/u ],
            [ { pathways: [ { id: 'p', stages: [ stage('waiting', 'W'), stage('x', 'X'), stage('x'), stage('done', 'D') ] } ] },
                'duplicate_stage_in_pathway', /"x"/u ],
            [ { pathway: 'ghost' }, 'unknown_pathway', /ghost/u ],
            [ { stations: [ { id: 'a', lounge: 'l', stages: [ 'waiting' ] } ] }, 'station_stages', /station "a"/u ],
            [ { stations: [ { id: 'a', lounge: 'l', stages: [ 'intake', 'examination' ] } ] }, 'station_stages', /alone/u ],
            [ { stations: [ { id: 'a', lounge: 'l', stages: [ 'intake' ] }, { id: 'a', lounge: 'm', stages: [ 'intake' ] } ] },
                'duplicate_station', /two stations are "a"/u ],
            [ { stations: [ { id: 'a', lounge: 'L', stages: [ 'intake' ] }, { id: 'b', lounge: 'l', stages: [ 'intake' ] } ] },
                'duplicate_lounge', /lounge/u ],
            [ { clinics: [ { hisCodes: [ 'A' ], id: 'x' }, { hisCodes: [ 'A' ], id: 'y' } ] }, 'duplicate_hiscode', /"A"/u ]
        ];

        for (const [ center, rule, reason ] of cases) {
            const refusal = checkLayout(layoutOf(center));

            assert.equal(refusal?.rule, rule, JSON.stringify(center));
            assert.match(refusal?.reason ?? '', reason);
        }
    });

    it('refuses a default video that is not in the catalogue, and a pathway stage that is not in the catalog', () => {
        const withVideo = buildLayout({ centers: [ { id: 'c1', pathways: [
            { id: 'p', stages: [ stage('waiting', 'W'), { defaultVideo: 'nope', id: 'done', name: 'D' } ] }
        ], stations: [] } ] });

        assert.equal(checkLayout(withVideo)?.rule, 'unknown_default_video');

        const valid = buildLayout(SOURCE);

        assert.equal(checkLayout({ ...valid, stages: valid.stages.filter(s => s.id !== 'lab') })?.rule,
            'pathway_stage_not_in_catalog');
    });
});
