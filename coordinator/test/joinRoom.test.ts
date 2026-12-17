import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CoordinatorService } from '../src/coordinatorService.ts';
import type { Prosody } from '../src/prosody.ts';
import type { RecorderBot } from '../src/recorderBot.ts';
import { parseRoleMarker } from '../src/rooms.ts';
import { Store } from '../src/store.ts';

import { newCoordinatorService } from './serviceOver.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' }
});

const NURSE = { id: 'n-1', name: 'Nurse Nok' };
const patient = (hn: string) =>
    ({ endpointId: `e-${hn}`, hidden: false, identity: { user: { hospital_role: 'patient', id: `p-${hn}` } } });
const staff = (id: string) => ({ endpointId: `e-${id}`, hidden: false, identity: { user: { hospital_role: 'staff', id } } });

/**
 * Reads a token's claims, after checking its signature against the service's key.
 *
 * @param {string} token - The token.
 * @returns {Record<string, unknown>}
 */
function claimsOf(token: string): Record<string, unknown> {
    const [ header, payload, signature ] = token.split('.');

    assert.ok(verify('sha256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')));

    return JSON.parse(Buffer.from(payload, 'base64url').toString());
}

describe('a coordinator joins a patient\'s room from the screen (ADR 0024)', () => {
    let rooms: { name: string; occupants: unknown[]; }[];
    let service: CoordinatorService;
    let store: Store;

    beforeEach(() => {
        rooms = [];
        store = new Store(mkdtempSync(join(tmpdir(), 'join-')));
        service = newCoordinatorService({
            auditKey: 'audit-key',
            layout: {
                centers: [ {
                    id: 'c1',
                    stations: [ { id: 'examination', lounge: 'lounge-exam', stages: [ 'examination' ] } ]
                } ]
            },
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
            timeZone: 'UTC',
            token: { audience: 'jitsi', issuer: 'coordinator', subject: 'meet' }
        });
    });

    afterEach(() => {
        service.stop();
        store.close();
    });

    it('gives a staff token for that one room, under the coordinator\'s verified identity, good for five minutes', async () => {
        rooms = [ { name: 'HN-1', occupants: [ patient('HN-1') ] } ];

        const before = Math.floor(Date.now() / 1000);
        const result = await service.joinRoom(NURSE, 'HN-1');

        assert.equal(result.refused, undefined);

        const claims = claimsOf(result.token as string);

        assert.equal(claims.room, 'hn-1');
        assert.equal(claims.iss, 'coordinator');
        assert.equal(claims.aud, 'jitsi');
        assert.deepEqual(claims.context, { user: { hospital_role: 'staff', id: 'n-1', name: 'Nurse Nok' } });
        assert.ok((claims.exp as number) >= before + 300 && (claims.exp as number) <= before + 301);
    });

    it('names a coordinator who has no name by their id', async () => {
        rooms = [ { name: 'HN-1', occupants: [ patient('HN-1') ] } ];

        const { token } = await service.joinRoom({ id: 'n-2' }, 'HN-1');

        assert.deepEqual(claimsOf(token as string).context, { user: { hospital_role: 'staff', id: 'n-2', name: 'n-2' } });
    });

    it('lets them in while staff are already there', async () => {
        rooms = [ { name: 'HN-1', occupants: [ patient('HN-1'), staff('d-1') ] } ];

        assert.ok((await service.joinRoom(NURSE, 'HN-1')).token);
    });

    it('refuses a room the patient is not in, and gives no token', async () => {
        rooms = [ { name: 'HN-1', occupants: [ staff('d-1') ] } ];

        assert.deepEqual(await service.joinRoom(NURSE, 'HN-1'), { refused: 'patient_absent' });
        assert.deepEqual(await service.joinRoom(NURSE, 'HN-2'), { refused: 'patient_absent' });
    });

    it('refuses a station\'s lounge', async () => {
        rooms = [ { name: 'lounge-exam', occupants: [ staff('d-1') ] } ];

        assert.deepEqual(await service.joinRoom(NURSE, 'lounge-exam'), { refused: 'not_a_patients_room' });
    });

    it('audits every join, given or refused, naming the room by its keyed reference only', async () => {
        rooms = [ { name: 'HN-1', occupants: [ patient('HN-1') ] } ];

        await service.joinRoom(NURSE, 'HN-1');
        await service.joinRoom(NURSE, 'HN-2');

        const joins = service.audit(10).filter(e => e.kind === 'join')
            .map(({ destination, issuer, outcome, reason }) => ({ destination, issuer, outcome, reason }));

        assert.equal(joins.length, 2);
        assert.deepEqual(joins.map(({ issuer, outcome, reason }) => ({ issuer, outcome, reason })).sort((a, b) =>
            a.outcome.localeCompare(b.outcome)), [
            { issuer: 'n-1', outcome: 'ok', reason: undefined },
            { issuer: 'n-1', outcome: 'refused', reason: 'patient_absent' }
        ]);
        assert.doesNotMatch(JSON.stringify(joins), /HN-|hn-/);
        assert.equal(new Set(joins.map(j => j.destination)).size, 2);
    });
});
