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

const QUESTIONS: { choices: [string, string]; text: string; }[] = [ { choices: [ 'Yes', 'No' ], text: 'Any fever?' } ];

const SOURCE = {
    centers: [ {
        id: 'c1',
        name: 'Heart center',
        pathways: [ { id: 'default', name: 'Usual', stages: [
            { defaultVideo: 'v-default', id: 'waiting' }, { id: 'examination' }, { id: 'done' }
        ] } ],
        stations: [ { id: 'st-exam', lounge: 'lounge-exam', stages: [ 'examination' ] } ]
    } ],
    questionnaires: [
        { id: 'q-fever', questions: QUESTIONS, title: 'Fever' },
        { id: 'q-spare', questions: QUESTIONS, title: 'Spare' }
    ],
    stages: [ { id: 'waiting', name: 'Waiting' }, { id: 'examination', name: 'Doctor' }, { id: 'done', name: 'Done' } ],
    videos: [
        { file: 'videos/default.mp4', id: 'v-default', title: 'Default' },
        { file: 'videos/other.mp4', id: 'v-other', title: 'Other' },
        { file: 'videos/spare.mp4', id: 'v-spare', title: 'Spare' }
    ]
};

interface ILayoutBody {
    layout: {
        centers: { pathways: { id: string; stages: { defaultVideo?: string; id: string; }[]; }[]; }[];
        questionnaires?: { id: string; questions: { choices: string[]; text: string; }[]; title: string; }[];
        videos?: { file: string; id: string; title: string; }[];
    };
    removed: { id: string; kind: string; }[];
    version: number;
}

describe('the questionnaires and waiting videos of the layout, through the admin API', () => {
    let base: string;
    let rooms: unknown[];
    let server: Server;
    let service: CoordinatorService;
    let store: Store;

    const session = (id: string) => signSession({ id }, KEY, 3600_000);
    const get = async () => await (await fetch(`${base}/admin/api/layout`, { headers: { authorization: `Bearer ${session('admin-1')}` } })).json() as ILayoutBody;
    const edit = async (change: (layout: ILayoutBody['layout']) => void) => {
        const current = await get();

        change(current.layout);

        return await fetch(`${base}/admin/api/layout`, {
            body: JSON.stringify({ layout: current.layout, version: current.version }),
            headers: { authorization: `Bearer ${session('admin-1')}`, 'content-type': 'application/json' },
            method: 'PUT'
        });
    };
    const refusalsOf = async (response: Response) => {
        assert.equal(response.status, 422);

        return (await response.json() as { refusals: { code: string; part: { id: string; kind: string; }; reason: string; rule?: string;
            users: { count?: number; kind: string; names?: string[]; }[]; }[]; }).refusals;
    };

    beforeEach(async () => {
        rooms = [];
        store = new Store(mkdtempSync(join(tmpdir(), 'layout-parts-')));
        service = newCoordinatorService({
            auditKey: 'audit-key',
            layout: SOURCE,
            prosody: { rooms: async () => ({ rooms }) } as unknown as Prosody,
            recorderBot: { recordRoom: async () => 'c-1' } as unknown as RecorderBot,
            retentionMs: 90 * 24 * 3600_000,
            retentionSweepMs: 3600_000,
            roleMarkers: {
                patient: parseRoleMarker('user.hospital_role=patient', 'X'),
                staff: parseRoleMarker('user.hospital_role=staff', 'X'),
                videoPlayer: parseRoleMarker('user.hospital_role=video_player', 'X')
            },
            signingKey: { kid: 'k1', privateKey },
            store,
            timeZone: 'UTC',
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' },
            videoBaseUrl: 'https://meet.example/',
            videoPlayer: { play: async () => undefined, playingRooms: async () => [], stop: async () => undefined }
        });
        runCoordinatorAccounts(store, [ 'add', 'admin-1' ], T0);
        runCoordinatorAccounts(store, [ 'admin', 'admin-1' ], T0);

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

    describe('questionnaires', () => {
        it('a new questionnaire is sent at once, with no restart', async () => {
            const { encounter } = await service.startEncounter('HN1', { center: 'c1' });

            assert.equal((await service.sendQuestionnaire(encounter?.id as string, 'q-new', 'coord-1')).refused, 'unknown_questionnaire');
            assert.equal((await edit(layout => {
                layout.questionnaires?.push({ id: 'q-new', questions: [ { choices: [ 'Better', 'Worse' ], text: 'How is the pain?' } ], title: 'Pain' });
            })).status, 200);

            const { refused, sent } = await service.sendQuestionnaire(encounter?.id as string, 'q-new', 'coord-1');

            assert.equal(refused, undefined);
            assert.equal(sent?.title, 'Pain');
            assert.deepEqual(sent?.questions[0]?.choices, [ 'Better', 'Worse' ]);
        });

        it('changing the questions is audited with before and after', async () => {
            await edit(layout => {
                (layout.questionnaires ?? [])[1]!.title = 'Spare, renamed';
            });

            const entry = store.audit(10).find(e => e.kind === 'layout');

            assert.equal(entry?.target, 'questionnaire:q-spare');
            assert.equal(entry?.action, 'change');
        });

        it('refuses a questionnaire without two choices on every question', async () => {
            const response = await edit(layout => {
                (layout.questionnaires ?? [])[0]!.questions[0]!.choices = [ 'Only one' ];
            });

            assert.equal(response.status, 400);
            assert.equal(store.layout().version, 1);
        });

        it('refuses removing one sent and not answered, naming how many', async () => {
            const { encounter } = await service.startEncounter('HN1', { center: 'c1' });

            await service.sendQuestionnaire(encounter?.id as string, 'q-fever', 'coord-1');

            const [ refusal ] = await refusalsOf(await edit(layout => {
                layout.questionnaires = layout.questionnaires?.filter(q => q.id !== 'q-fever');
            }));

            assert.equal(refusal?.code, 'in_use');
            assert.deepEqual(refusal?.part, { id: 'q-fever', kind: 'questionnaire', name: 'Fever' });
            assert.deepEqual(refusal?.users, [ { count: 1, kind: 'questionnaires_sent' } ]);
            assert.equal(store.layout().version, 1);
            assert.ok(service.questionnaireCatalogue().some(q => q.id === 'q-fever'));
        });

        it('lets one go that was answered, and keeps its id from being used again', async () => {
            const { encounter } = await service.startEncounter('HN1', { center: 'c1' });
            const { sent } = await service.sendQuestionnaire(encounter?.id as string, 'q-fever', 'coord-1');

            assert.ok(sent);
            rooms = [ { name: 'HN1', occupants: [ { endpointId: 'e-pat', hidden: false, identity: { user: { hospital_role: 'patient', id: 'p-1' } } } ] } ];
            assert.deepEqual(await service.answerQuestionnaire('p-1', sent.id, [ 0 ]), {});
            assert.equal((await edit(layout => {
                layout.questionnaires = layout.questionnaires?.filter(q => q.id !== 'q-fever');
            })).status, 200);

            const again = await edit(layout => {
                layout.questionnaires?.push({ id: 'q-fever', questions: QUESTIONS, title: 'Fever again' });
            });

            assert.equal(again.status, 422);
            assert.equal((await refusalsOf(again))[0]?.rule, 'id_reused');
        });

        it('lets an unused one go, listing it as removed', async () => {
            assert.equal((await edit(layout => {
                layout.questionnaires = layout.questionnaires?.filter(q => q.id !== 'q-spare');
            })).status, 200);
            assert.deepEqual((await get()).removed.map(r => [ r.kind, r.id ]), [ [ 'questionnaire', 'q-spare' ] ]);
            assert.deepEqual(service.questionnaireCatalogue().map(q => q.id), [ 'q-fever' ]);
        });
    });

    describe('waiting videos', () => {
        it('a new video is chosen from the catalogue at once', async () => {
            assert.equal((await edit(layout => {
                layout.videos?.push({ file: 'videos/new.mp4', id: 'v-new', title: 'New' });
            })).status, 200);
            assert.deepEqual(service.videoCatalogue().map(v => v.id), [ 'v-default', 'v-other', 'v-spare', 'v-new' ]);
        });

        it('refuses a video with no file', async () => {
            const response = await edit(layout => {
                layout.videos?.push({ file: '', id: 'v-new', title: 'New' });
            });

            assert.equal(response.status, 400);
        });

        it('refuses removing one a stage plays by default, naming the pathway', async () => {
            const [ refusal ] = await refusalsOf(await edit(layout => {
                layout.videos = layout.videos?.filter(v => v.id !== 'v-default');
            }));

            assert.equal(refusal?.code, 'in_use');
            assert.deepEqual(refusal?.part, { id: 'v-default', kind: 'video', name: 'Default' });
            assert.deepEqual(refusal?.users, [ { kind: 'default_video', names: [ 'c1/Usual' ] } ]);
        });

        it('refuses removing one that is playing, naming how many rooms', async () => {
            const { encounter } = await service.startEncounter('HN1', { center: 'c1' });

            assert.equal((await service.playVideo(encounter?.id as string, 'coord-1', 'v-other')).video, 'v-other');

            const [ refusal ] = await refusalsOf(await edit(layout => {
                layout.videos = layout.videos?.filter(v => v.id !== 'v-other');
            }));

            assert.deepEqual(refusal?.users, [ { count: 1, kind: 'video_playing' } ]);
        });

        it('names both uses when a video is the default of a stage and is playing', async () => {
            const { encounter } = await service.startEncounter('HN1', { center: 'c1' });

            await service.playVideo(encounter?.id as string, 'coord-1');

            const [ refusal ] = await refusalsOf(await edit(layout => {
                layout.videos = layout.videos?.filter(v => v.id !== 'v-default');
            }));

            assert.deepEqual(refusal?.users.map(u => u.kind), [ 'video_playing', 'default_video' ]);
        });

        it('lets an unused one go, and changes the title and the file of one in use', async () => {
            assert.equal((await edit(layout => {
                layout.videos = layout.videos?.filter(v => v.id !== 'v-spare');
                (layout.videos ?? [])[0]!.file = 'videos/default-v2.mp4';
                (layout.videos ?? [])[0]!.title = 'Default v2';
            })).status, 200);
            assert.deepEqual(service.videoCatalogue().map(v => [ v.id, v.file ]), [
                [ 'v-default', 'videos/default-v2.mp4' ], [ 'v-other', 'videos/other.mp4' ]
            ]);
        });
    });
});
