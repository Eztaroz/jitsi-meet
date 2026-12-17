import assert from 'node:assert/strict';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';

import type { CoordinatorService } from '../src/coordinatorService.ts';
import { HttpError } from '../src/http.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import type { ICoordinatorAuth } from '../src/screenAuth.ts';
import { type IScreenSso, createScreenRoutes } from '../src/screenRoutes.ts';
import { sessionKeyFrom, signSession } from '../src/screenSession.ts';

describe('the coordinator screen files', () => {
    let server: Server;
    let base: string;

    before(async () => {
        const handle = createScreenRoutes({
            act: async () => false,
            screen: {
                acceptedAudiences: [],
                acceptedIssuers: [],
                keyFor: async () => undefined,
                marker: parseRoleMarker('user.hospital_role=coordinator', 'X') as never
            } as ICoordinatorAuth,
            service: {} as CoordinatorService
        });

        server = createServer((req, res) => {
            handle(req, res, undefined).catch(error => {
                res.writeHead(error instanceof HttpError ? error.status : 500).end();
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(() => {
        server.close();
    });

    it('serves the screen script as JavaScript', async () => {
        const response = await fetch(`${base}/screen/screen.js`);

        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
    });

    it('serves the screen script with its types stripped', async () => {
        const body = await (await fetch(`${base}/screen/screen.js`)).text();

        assert.match(body, /coordinator-token/);
        assert.doesNotMatch(body, /\binterface\s+\w+\s*\{/);
        assert.doesNotMatch(body, /\bas (HTML\w+|string|unknown)\b/);
        assert.doesNotMatch(body, /\)\s*:\s*(void|string|boolean|Promise<[^>]*>)\s*(\{|=>)/);
    });

    it('does not serve the TypeScript source', async () => {
        const response = await fetch(`${base}/screen/screen.ts`);

        assert.equal(response.status, 404);
    });

    // Behind the web server's proxy the screen lives at /coordinator/screen (ADR 0008), so nothing it loads or calls
    // may start with "/": a root-absolute URL would leave the prefix.
    it('loads its assets by relative URLs', async () => {
        const page = await (await fetch(`${base}/screen`)).text();
        const urls = [ ...page.matchAll(/\b(?:href|src)="([^"]*)"/g) ].map(match => match[1]);

        assert.deepEqual(urls.filter(url => url.startsWith('/')), []);
        assert.ok(urls.includes('screen/screen.css'));
        assert.ok(urls.includes('screen/screen.js'));
    });

    it('calls its API by relative URLs', async () => {
        const script = await (await fetch(`${base}/screen/screen.js`)).text();
        const calls = [ ...script.matchAll(/fetch\(\s*[`'"]([^`'"]*)/g) ].map(match => match[1]);

        assert.ok(calls.length > 0);
        assert.deepEqual(calls.filter(url => url.startsWith('/')), []);
    });

    const WEIGHTS = [ 'Regular', 'Medium', 'SemiBold', 'Bold' ];

    WEIGHTS.forEach(weight => {
        it(`serves the Niramit ${weight} font by name`, async () => {
            const response = await fetch(`${base}/screen/fonts/Niramit-${weight}.woff2`);

            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), 'font/woff2');
            assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 4).toString('latin1'), 'wOF2');
        });
    });

    it('serves nothing else under the fonts path', async () => {
        for (const path of [ '', '/', '/OFL.txt', '/Niramit-Regular.ttf', '/Niramit-Light.woff2', '/..%2Fscreen.ts',
            '/%2e%2e/screen.ts' ]) {
            assert.equal((await fetch(`${base}/screen/fonts${path}`)).status, 404, `/screen/fonts${path}`);
        }
    });

    it('styles the screen with its own fonts only, by relative URLs', async () => {
        const css = await (await fetch(`${base}/screen/screen.css`)).text();
        const urls = [ ...css.matchAll(/url\(\s*['"]?([^'")]+)/g) ].map(match => match[1]);

        assert.deepEqual(urls.sort(), WEIGHTS.map(weight => `fonts/Niramit-${weight}.woff2`).sort());
        assert.doesNotMatch(css, /@import|https?:/);
    });
});

describe('joining a patient\'s room from the screen (ADR 0024)', () => {
    const KEY = sessionKeyFrom('api-secret');
    let asked: { coordinator: unknown; room: string; }[];
    let base: string;
    let server: Server;

    before(async () => {
        const handle = createScreenRoutes({
            act: async () => false,
            service: {
                layout: { centers: [] },
                rooms: async () => [],
                state: { encounters: [] },
                telemedToday: () => undefined,
                joinRoom: async (coordinator: unknown, room: string) => {
                    asked.push({ coordinator, room });

                    return room === 'HN-2' ? { refused: 'patient_absent' } : { token: 'join-token' };
                }
            } as unknown as CoordinatorService,
            sso: {
                accounts: {
                    coordinatorAccount: (id: string) => id === '12345' ? { name: 'From The List' } : undefined,
                    noteCoordinatorSignIn: () => undefined,
                    roleHeldBy: (id: string, role: string) => id === '12345' && role === 'r-1'
                        ? { acting: { centers: [], stages: [] }, id: 'r-1', name: 'R', viewing: { centers: [], stages: [] } }
                        : undefined
                } as unknown as IScreenSso['accounts'],
                authMedPsu: {} as IScreenSso['authMedPsu'],
                sessionKey: KEY,
                sessionTtlMs: 60_000
            }
        });

        server = createServer((req, res) => {
            const [ scheme, token ] = (req.headers.authorization ?? '').split(' ');

            handle(req, res, scheme === 'Bearer' ? token : undefined).catch(error => {
                res.writeHead(error instanceof HttpError ? error.status : 500).end();
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    beforeEach(() => {
        asked = [];
    });

    after(() => {
        server.close();
    });

    const join = (room: string, token?: string) => fetch(`${base}/screen/api/rooms/${encodeURIComponent(room)}/join`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        method: 'POST'
    });

    it('gives the signed-in coordinator a token for the room, asked under their verified identity', async () => {
        const response = await join('HN/1', signSession({ id: '12345', name: 'สมชาย ใจดี', role: 'r-1' }, KEY, 60_000));

        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { token: 'join-token' });
        assert.deepEqual(asked, [ { coordinator: { id: '12345', name: 'สมชาย ใจดี' }, room: 'HN/1' } ]);
    });

    it('answers 409 with the reason when the service refuses', async () => {
        const response = await join('HN-2', signSession({ id: '12345', role: 'r-1' }, KEY, 60_000));

        assert.equal(response.status, 409);
        assert.deepEqual(await response.json(), { error: 'patient_absent' });
    });

    it('lets no one join without signing in as a coordinator', async () => {
        assert.equal((await join('HN-1')).status, 401);
        assert.equal((await join('HN-1', signSession({ id: '99999' }, KEY, 60_000))).status, 403);
        assert.deepEqual(asked, []);
    });

    it('takes a join by POST only', async () => {
        const response = await fetch(`${base}/screen/api/rooms/HN-1/join`, {
            headers: { authorization: `Bearer ${signSession({ id: '12345', role: 'r-1' }, KEY, 60_000)}` }
        });

        assert.equal(response.status, 404);
        assert.deepEqual(asked, []);
    });
});
