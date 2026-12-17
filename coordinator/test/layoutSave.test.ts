import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createAdminRoutes } from '../src/adminRoutes.ts';
import { runCoordinatorAccounts } from '../src/coordinatorAccounts.ts';
import type { CoordinatorService } from '../src/coordinatorService.ts';
import { HttpError } from '../src/http.ts';
import type { Prosody } from '../src/prosody.ts';
import type { RecorderBot } from '../src/recorderBot.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import { sessionKeyFrom, signSession } from '../src/screenSession.ts';
import { Store } from '../src/store.ts';

import { newCoordinatorService } from './serviceOver.ts';

const KEY = sessionKeyFrom('api-secret');
const T0 = new Date('2030-01-01T08:00:00Z');

const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' }
});

const staff = { endpointId: 'e-s1', hidden: false, identity: { user: { hospital_role: 'staff', id: 's-1', name: 'Sam' } } };

const FULL = [ 'waiting', 'lab', 'examination', 'done' ];

/** A layout of two centers, as the database holds it once seeded: every center has its `default` pathway. */
const SOURCE = {
    centers: [ {
        clinics: [ { hisCodes: [ 'A1' ], id: 'gyn', name: 'Gynecology', pathway: 'long' }, { id: 'ent', name: 'ENT' } ],
        id: 'c1',
        name: 'Heart center',
        pathways: [
            { id: 'default', stages: FULL.map(id => ({ id })) },
            { id: 'long', name: 'Long', stages: FULL.map(id => ({ id })) }
        ],
        stations: [
            { id: 'st-lab', lounge: 'lounge-lab', name: 'Lab', stages: [ 'lab' ] },
            { id: 'st-exam', lounge: 'lounge-exam', stages: [ 'examination' ] }
        ]
    }, {
        id: 'c2',
        name: 'Eye center',
        pathways: [ { id: 'default', stages: [ 'waiting', 'examination', 'done' ].map(id => ({ id })) } ],
        stations: [ { id: 'st-eye', lounge: 'lounge-eye', stages: [ 'examination' ] } ]
    } ],
    stages: [ { id: 'waiting', name: 'Waiting' }, { id: 'lab', name: 'Lab' }, { id: 'examination', name: 'Doctor' }, { id: 'done', name: 'Done' } ],
    videos: [ { file: 'videos/a.mp4', id: 'v1', title: 'Welcome' } ]
};

interface ILayoutBody {
    layout: {
        centers: { clinics?: { hisCodes?: string[]; id: string; name?: string; pathway?: string; }[]; id: string; name?: string;
            pathways: { id: string; name?: string; stages: { defaultVideo?: string; id: string; }[]; }[];
            stations: { id: string; lounge: string; name?: string; stages: string[]; }[]; }[];
        stages: { id: string; name: string; }[];
        videos?: { file: string; id: string; title: string; }[];
    };
    removed: { at: string; by: string; id: string; kind: string; }[];
    version: number;
}

describe('saving the layout through the admin API', () => {
    let base: string;
    let rooms: unknown[];
    let server: Server;
    let service: CoordinatorService;
    let store: Store;

    const session = (id: string) => signSession({ id }, KEY, 3600_000);
    const get = async () => await (await fetch(`${base}/admin/api/layout`, { headers: { authorization: `Bearer ${session('admin-1')}` } })).json() as ILayoutBody;
    const put = (body: unknown, who = 'admin-1') => fetch(`${base}/admin/api/layout`, {
        body: JSON.stringify(body),
        headers: { authorization: `Bearer ${session(who)}`, 'content-type': 'application/json' },
        method: 'PUT'
    });

    /** Reads the layout, lets the test edit it, and saves it at the version it was read at. */
    const edit = async (change: (layout: ILayoutBody['layout']) => void, version?: number) => {
        const current = await get();

        change(current.layout);

        return await put({ layout: current.layout, version: version ?? current.version });
    };

    beforeEach(async () => {
        rooms = [];
        store = new Store(mkdtempSync(join(tmpdir(), 'layout-save-')));
        service = newCoordinatorService({
            auditKey: 'audit-key',
            layout: SOURCE,
            prosody: { rooms: async () => ({ rooms }) } as unknown as Prosody,
            recorderBot: { recordRoom: async () => 'c-1' } as unknown as RecorderBot,
            retentionMs: 90 * 24 * 3600_000,
            retentionSweepMs: 3600_000,
            roleMarkers: {
                patient: parseRoleMarker('user.hospital_role=patient', 'X'),
                staff: parseRoleMarker('user.hospital_role=staff', 'X')
            },
            signingKey: { kid: 'k1', privateKey },
            store,
            timeZone: 'Asia/Bangkok',
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
        });
        runCoordinatorAccounts(store, [ 'add', 'admin-1' ], T0);
        runCoordinatorAccounts(store, [ 'admin', 'admin-1' ], T0);
        runCoordinatorAccounts(store, [ 'add', 'plain-1' ], T0);

        const handle = createAdminRoutes({ service, sso: { accounts: store, sessionKey: KEY } });

        server = createServer((req, res) => {
            handle(req, res, req.headers.authorization?.replace('Bearer ', '')).catch(error => {
                res.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
                    .end(JSON.stringify({ error: error.message }));
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(() => {
        server.close();
        service.stop();
        store.close();
    });

    it('reads the layout with its version', async () => {
        const body = await get();

        assert.equal(body.version, 1);
        assert.deepEqual(body.layout.centers.map(c => c.id), [ 'c1', 'c2' ]);
        assert.deepEqual(body.removed, []);
    });

    it('leaves the layout to administrators', async () => {
        const body = await get();

        assert.equal((await put(body, 'plain-1')).status, 403);
        assert.equal(store.layout().version, 1);
    });

    it('saves a new clinic, bumps the version, and swaps it into the running service', async () => {
        const response = await edit(layout => {
            layout.centers[0]?.clinics?.push({ hisCodes: [ 'B2' ], id: 'eye', name: 'Eyes' });
        });

        assert.equal(response.status, 200);
        assert.equal(((await response.json()) as ILayoutBody).version, 2);
        assert.equal(store.layout().version, 2);
        assert.deepEqual(service.layout.centers[0]?.clinics?.map(c => c.id), [ 'gyn', 'ent', 'eye' ]);
    });

    it('audits each change with what it was before and after', async () => {
        await edit(layout => {
            layout.centers[0]?.clinics?.push({ id: 'eye', name: 'Eyes' });
            (layout.centers[0]?.clinics as { name: string; }[])[1].name = 'Ear, nose, throat';
            layout.centers[1]?.stations.pop();
        });

        const entries = store.audit(50).filter(e => e.kind === 'layout').reverse();

        assert.deepEqual(entries.map(e => [ e.action, e.target, e.issuer, e.version ]), [
            [ 'change', 'clinic:c1/ent', 'admin-1', 2 ],
            [ 'add', 'clinic:c1/eye', 'admin-1', 2 ],
            [ 'remove', 'station:c2/st-eye', 'admin-1', 2 ]
        ]);
        assert.equal(entries[1]?.before, null);
        assert.deepEqual(entries[1]?.after, { data: {}, name: 'Eyes' });
        assert.deepEqual(entries[0]?.before, { data: {}, name: 'ENT' });
        assert.deepEqual(entries[0]?.after, { data: {}, name: 'Ear, nose, throat' });
        assert.equal(entries[2]?.after, null);
    });

    it('answers 409 with the layout as it is when the draft was read from an older version', async () => {
        const first = await get();

        assert.equal((await edit(layout => {
            layout.centers[0]?.clinics?.push({ id: 'eye', name: 'Eyes' });
        })).status, 200);

        const stale = await put({ layout: first.layout, version: first.version });
        const body = await stale.json() as ILayoutBody & { error: string; };

        assert.equal(stale.status, 409);
        assert.equal(body.error, 'stale_version');
        assert.equal(body.version, 2);
        assert.ok(body.layout.centers[0]?.clinics?.some(c => c.id === 'eye'));
        assert.equal(store.layout().version, 2);
    });

    it('lists removed parts with when and by whom, and never lets their ids be used again', async () => {
        assert.equal((await edit(layout => {
            layout.centers[0]?.clinics?.pop();
        })).status, 200);

        const body = await get();

        assert.equal(body.version, 2);
        assert.deepEqual(body.removed.map(r => [ r.kind, r.id, r.by ]), [ [ 'clinic', 'ent', 'admin-1' ] ]);
        assert.ok(body.removed[0]?.at);

        const again = await edit(layout => {
            layout.centers[0]?.clinics?.push({ id: 'ent', name: 'ENT again' });
        });
        const refused = await again.json() as { refusals: { rule: string; }[]; };

        assert.equal(again.status, 422);
        assert.equal(refused.refusals[0]?.rule, 'id_reused');
    });

    describe('refuses removing a part in use, naming what uses it', () => {
        const refusalsOf = async (response: Response) => {
            assert.equal(response.status, 422);

            return (await response.json() as { error: string; refusals: { code: string; part: { id: string; kind: string; }; users: { count?: number; kind: string; names?: string[]; stage?: string; }[]; }[]; }).refusals;
        };

        it('a clinic with open encounters, with the count', async () => {
            await service.startEncounter('HN1', { center: 'c1', clinic: 'ent' });
            await service.startEncounter('HN2', { center: 'c1', clinic: 'ent' });

            const [ refusal ] = await refusalsOf(await edit(layout => {
                layout.centers[0]?.clinics?.pop();
            }));

            assert.equal(refusal?.code, 'in_use');
            assert.deepEqual(refusal?.part, { id: 'ent', kind: 'clinic', name: 'ENT', scope: 'c1' });
            assert.deepEqual(refusal?.users, [ { count: 2, kind: 'encounters' } ]);
            assert.equal(store.layout().version, 1);
        });

        it('a center, by its open encounters and the roles that name it', async () => {
            await service.startEncounter('HN1', { center: 'c2' });
            store.addCoordinatorRole({
                acting: { centers: [], stages: [] }, id: 'r1', name: 'Eye desk', viewing: { centers: [ 'c2' ], stages: [ 'waiting' ] }
            });

            const refusals = await refusalsOf(await edit(layout => {
                layout.centers.pop();
            }));
            const center = refusals.find(r => r.part.kind === 'center');

            assert.deepEqual(center?.users, [ { count: 1, kind: 'encounters' }, { kind: 'roles', names: [ 'Eye desk' ] } ]);
        });

        it('a station with staff in its lounge or in a room on its behalf', async () => {
            rooms = [ { name: 'lounge-lab', occupants: [ staff ] } ];
            await service.rooms();

            const [ refusal ] = await refusalsOf(await edit(layout => {
                layout.centers[0]?.stations.shift();
            }));

            assert.equal(refusal?.part.id, 'st-lab');
            assert.deepEqual(refusal?.users, [ { count: 1, kind: 'staff' } ]);
        });

        it('a stage, by the encounters in it, the roles naming it and the pathways listing it', async () => {
            const { encounter } = await service.startEncounter('HN1', { center: 'c1' });

            await service.changeStage(encounter?.id as string, 'lab', 'coord-1');
            store.addCoordinatorRole({
                acting: { centers: [], stages: [] }, id: 'r1', name: 'Lab desk', viewing: { centers: [ 'c1' ], stages: [ 'lab' ] }
            });

            const [ refusal ] = await refusalsOf(await edit(layout => {
                layout.stages = layout.stages.filter(s => s.id !== 'lab');
            }));

            assert.deepEqual(refusal?.users.map(u => u.kind), [ 'encounters', 'roles', 'pathways' ]);
            assert.deepEqual(refusal?.users[0], { count: 1, kind: 'encounters' });
            assert.deepEqual(refusal?.users[1]?.names, [ 'Lab desk' ]);
        });

        it('a stage taken out of a pathway while encounters of it are in that stage', async () => {
            const { encounter } = await service.startEncounter('HN1', { center: 'c1' });

            await service.changeStage(encounter?.id as string, 'lab', 'coord-1');

            const [ refusal ] = await refusalsOf(await edit(layout => {
                const pathway = layout.centers[0]?.pathways.find(p => p.id === 'default');

                if (pathway) {
                    pathway.stages = pathway.stages.filter(s => s.id !== 'lab');
                }
            }));

            assert.equal(refusal?.part.kind, 'pathway');
            assert.deepEqual(refusal?.users, [ { count: 1, kind: 'encounters', stage: 'lab' } ]);
        });

        it('lets a done encounter go: it does not use the stage before done', async () => {
            const { encounter } = await service.startEncounter('HN1', { center: 'c1', clinic: 'ent' });

            await service.changeStage(encounter?.id as string, 'done', 'coord-1');

            assert.equal((await edit(layout => {
                layout.centers[0]?.clinics?.pop();
            })).status, 200);
        });
    });

    describe('refuses a layout that breaks a rule, naming it', () => {
        const ruleOf = async (response: Response) => {
            assert.equal(response.status, 422);

            return (await response.json() as { refusals: { code: string; reason: string; rule: string; }[]; }).refusals[0];
        };

        it('a pathway that does not start with waiting or end with done', async () => {
            const start = await ruleOf(await edit(layout => {
                const pathway = layout.centers[0]?.pathways.find(p => p.id === 'long');

                pathway?.stages.reverse();
            }));

            assert.equal(start?.rule, 'pathway_must_start_with_waiting');
        });

        it('a center without its default pathway, and a new one made without it', async () => {
            const kept = await ruleOf(await edit(layout => {
                layout.centers[1]?.pathways.pop();
            }));

            assert.equal(kept?.rule, 'default_pathway_kept');

            const added = await ruleOf(await edit(layout => {
                layout.centers.push({ id: 'c3', name: 'New', pathways: [], stations: [] });
            }));

            assert.equal(added?.rule, 'default_pathway_kept');
        });

        it('a station serving a stage no pathway of its center has', async () => {
            const refusal = await ruleOf(await edit(layout => {
                layout.centers[1]?.stations.push({ id: 'st-new', lounge: 'lounge-new', stages: [ 'lab' ] });
            }));

            assert.equal(refusal?.rule, 'station_stages');
        });

        it('a stage of a pathway that is not in the catalog', async () => {
            const refusal = await ruleOf(await edit(layout => {
                layout.centers[0]?.pathways[0]?.stages.splice(1, 0, { id: 'unknown' });
            }));

            assert.equal(refusal?.rule, 'pathway_stage_not_in_catalog');
        });

        it('HIS codes that are not one to three letters or digits, and a lounge that changes', async () => {
            const codes = await ruleOf(await edit(layout => {
                (layout.centers[0]?.clinics ?? [])[0]!.hisCodes = [ 'TOOLONG' ];
            }));
            const lounge = await ruleOf(await edit(layout => {
                (layout.centers[0]?.stations ?? [])[0]!.lounge = 'lounge-other';
            }));

            assert.equal(codes?.rule, 'hiscode_format');
            assert.equal(lounge?.rule, 'lounge_fixed');
        });

        it('a HIS code in two clinics, and a default video that does not exist', async () => {
            const code = await ruleOf(await edit(layout => {
                layout.centers[0]?.clinics?.push({ hisCodes: [ 'A1' ], id: 'dup', name: 'Dup' });
            }));
            const video = await ruleOf(await edit(layout => {
                (layout.centers[0]?.pathways ?? [])[0]!.stages[0]!.defaultVideo = 'nope';
            }));

            assert.equal(code?.rule, 'duplicate_hiscode');
            assert.equal(video?.rule, 'unknown_default_video');
        });

        it('an id a new part may not have', async () => {
            const refusal = await ruleOf(await edit(layout => {
                layout.centers[0]?.clinics?.push({ id: 'has space', name: 'X' });
            }));

            assert.equal(refusal?.rule, 'bad_id');
        });

        it('a draft that is not a layout, with 400', async () => {
            const response = await put({ layout: { centers: 'no', stages: [] }, version: 1 });

            assert.equal(response.status, 400);
            assert.equal(((await response.json()) as { error: string; }).error, 'malformed_layout');
        });
    });

    it('applies a change of a part in use to what comes next: an open encounter keeps its pathway', async () => {
        const { encounter } = await service.startEncounter('HN1', { center: 'c1', clinic: 'gyn' });

        assert.equal(encounter?.pathway, 'long');
        assert.equal((await edit(layout => {
            (layout.centers[0]?.clinics ?? [])[0]!.pathway = 'default';
        })).status, 200);

        assert.equal(service.state.encounters.find(e => e.id === encounter?.id)?.pathway, 'long');
        assert.equal((await service.startEncounter('HN2', { center: 'c1', clinic: 'gyn' })).encounter?.pathway, 'default');
    });

    it('renames a stage everywhere by changing the catalog alone', async () => {
        assert.equal((await edit(layout => {
            (layout.stages ?? []).find(s => s.id === 'lab')!.name = 'Laboratory';
        })).status, 200);
        assert.equal(service.layout.stages.find(s => s.id === 'lab')?.name, 'Laboratory');
    });

    describe('pathways as lanes and the stage catalog (#82)', () => {
        const refusalsOf = async (response: Response) => {
            assert.equal(response.status, 422);

            return (await response.json() as { refusals: { code: string; part: { id: string; kind: string; }; reason: string; rule?: string;
                users: { count?: number; kind: string; names?: string[]; stage?: string; }[]; }[]; }).refusals;
        };

        it('renames a catalog stage on the board of every center', async () => {
            assert.equal((await edit(layout => {
                layout.stages.find(s => s.id === 'examination')!.name = 'Physician';
            })).status, 200);

            // Both centers' default pathways hold `examination`, and the board draws every stage by the catalog's one name.
            assert.equal(service.stages().find(s => s.id === 'examination')?.name, 'Physician');
            assert.ok(service.layout.centers.every(c => c.pathways?.some(p => p.stages.some(s => s.id === 'examination'))));
        });

        it('reorders a pathway and applies it to an open encounter from its next stage change', async () => {
            const { encounter } = await service.startEncounter('HN1', { center: 'c1' });

            await service.changeStage(encounter?.id as string, 'lab', 'coord-1');
            assert.equal((await edit(layout => {
                const pathway = layout.centers[0]?.pathways.find(p => p.id === 'default');

                pathway!.stages = [ 'waiting', 'examination', 'lab', 'done' ].map(id => ({ id }));
            })).status, 200);

            assert.deepEqual(service.pathwayStages('default'), [ 'waiting', 'examination', 'lab', 'done' ]);

            const open = service.state.encounters.find(e => e.id === encounter?.id);

            assert.equal(open?.stage, 'lab');
            assert.equal(open?.pathway, 'default');
            await service.changeStage(encounter?.id as string, 'examination', 'coord-1');
            assert.equal(service.state.encounters.find(e => e.id === encounter?.id)?.stage, 'examination');
        });

        it('refuses to take `waiting` or `done` out of the catalog, or out of a pathway', async () => {
            const [ refusal ] = await refusalsOf(await edit(layout => {
                layout.stages = layout.stages.filter(s => s.id !== 'done');
            }));

            assert.ok(refusal);
            assert.equal((await edit(layout => {
                const pathway = layout.centers[0]?.pathways.find(p => p.id === 'default');

                pathway!.stages = pathway!.stages.filter(s => s.id !== 'waiting');
            })).status, 422);
        });

        it('refuses a stage a role names, and one a pathway holds, naming both', async () => {
            store.addCoordinatorRole({
                acting: { centers: [], stages: [ 'lab' ] }, id: 'r1', name: 'Lab desk', viewing: { centers: [ 'c1' ], stages: [ 'lab' ] }
            });

            const [ refusal ] = await refusalsOf(await edit(layout => {
                layout.stages = layout.stages.filter(s => s.id !== 'lab');
            }));

            assert.equal(refusal?.code, 'in_use');
            assert.deepEqual(refusal?.part, { id: 'lab', kind: 'stage', name: 'Lab' });
            assert.deepEqual(refusal?.users.map(u => u.kind), [ 'roles', 'pathways' ]);
            assert.deepEqual(refusal?.users[0]?.names, [ 'Lab desk' ]);
            assert.deepEqual(refusal?.users[1]?.names, [ 'c1/default', 'c1/Long' ]);
        });

        it('lets a stage that nothing holds be made and then removed', async () => {
            assert.equal((await edit(layout => {
                layout.stages.push({ id: 'xray', name: 'X-ray' });
            })).status, 200);
            assert.equal((await edit(layout => {
                layout.stages = layout.stages.filter(s => s.id !== 'xray');
            })).status, 200);
        });

        it('adds a pathway to a center and takes it out again while no encounter follows it', async () => {
            assert.equal((await edit(layout => {
                layout.centers[1]?.pathways.push({ id: 'quick', name: 'Quick', stages: [ 'waiting', 'done' ].map(id => ({ id })) });
            })).status, 200);
            assert.deepEqual(service.pathwayStages('quick'), [ 'waiting', 'done' ]);

            const { encounter } = await service.startEncounter('HN1', { center: 'c2', clinic: undefined });

            assert.ok(encounter);
            assert.equal((await edit(layout => {
                layout.centers[1]!.pathways = layout.centers[1]!.pathways.filter(p => p.id !== 'quick');
            })).status, 200);
            assert.equal((await edit(layout => {
                layout.centers[1]!.pathways = [];
            })).status, 422);
        });

        it('reads what is in use on the lanes: the patients in each stage of each pathway, and the stages roles name', async () => {
            const { encounter } = await service.startEncounter('HN1', { center: 'c1', clinic: 'gyn' });

            await service.changeStage(encounter?.id as string, 'lab', 'coord-1');
            await service.startEncounter('HN2', { center: 'c1' });
            await service.startEncounter('HN3', { center: 'c2' });
            store.addCoordinatorRole({
                acting: { centers: [], stages: [] }, id: 'r1', name: 'Lab desk', viewing: { centers: [ 'c1' ], stages: [ 'lab' ] }
            });

            const { use } = await (await fetch(`${base}/admin/api/layout`, { headers: { authorization: `Bearer ${session('admin-1')}` } }))
                .json() as { use: { encounters: { center: string; count: number; pathway: string; stage: string; }[]; roles: { name: string; stages: string[]; }[]; }; };
            const sorted = [ ...use.encounters ].sort((a, b) => `${a.center}/${a.pathway}/${a.stage}` < `${b.center}/${b.pathway}/${b.stage}` ? -1 : 1);

            assert.deepEqual(sorted, [
                { center: 'c1', count: 1, pathway: 'default', stage: 'waiting' },
                { center: 'c1', count: 1, pathway: 'long', stage: 'lab' },
                { center: 'c2', count: 1, pathway: 'default', stage: 'waiting' }
            ]);
            assert.deepEqual(use.roles, [ { id: 'r1', name: 'Lab desk', stages: [ 'lab' ] } ]);
        });
    });

    it('serves one save at a time: two from the same version, one wins and the other gets 409', async () => {
        const current = await get();
        const mine = structuredClone(current.layout);
        const theirs = structuredClone(current.layout);

        mine.centers[0]?.clinics?.push({ id: 'one', name: 'One' });
        theirs.centers[0]?.clinics?.push({ id: 'two', name: 'Two' });

        const [ a, b ] = await Promise.all([
            put({ layout: mine, version: current.version }), put({ layout: theirs, version: current.version })
        ]);

        assert.deepEqual([ a.status, b.status ].sort(), [ 200, 409 ]);
        assert.equal(store.layout().version, 2);
    });
});
