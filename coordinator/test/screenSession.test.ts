import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isSessionToken, sessionKeyFrom, signSession, verifySession } from '../src/screenSession.ts';

const KEY = sessionKeyFrom('api-secret');
const NOW = new Date('2030-01-01T08:00:00Z');
const HOUR = 60 * 60 * 1000;

describe('the coordinator screen\'s session token', () => {
    it('says who it is of, with the name, until it expires', () => {
        const token = signSession({ id: '12345', name: 'Coordinator C' }, KEY, 12 * HOUR, NOW);

        assert.deepEqual(verifySession(token, KEY, new Date(NOW.getTime() + 11 * HOUR)),
            { exp: NOW.getTime() / 1000 + 12 * 3600, id: '12345', name: 'Coordinator C' });
        assert.throws(() => verifySession(token, KEY, new Date(NOW.getTime() + 12 * HOUR)), /expired/u);
    });

    it('leaves the name out when there is none', () => {
        assert.deepEqual(verifySession(signSession({ id: '12345' }, KEY, HOUR, NOW), KEY, NOW), { exp: NOW.getTime() / 1000 + 3600, id: '12345' });
    });

    it('names the role the coordinator chose, and none before they have', () => {
        assert.equal(verifySession(signSession({ id: '12345', role: 'r-1' }, KEY, HOUR, NOW), KEY, NOW).role, 'r-1');
        assert.equal('role' in verifySession(signSession({ id: '12345' }, KEY, HOUR, NOW), KEY, NOW), false);
    });

    it('keeps the exp it is given instead of lasting its own time from now', () => {
        const first = signSession({ id: '12345' }, KEY, HOUR, NOW);
        const { exp } = verifySession(first, KEY, NOW);
        const later = new Date(NOW.getTime() + 30 * 60_000);
        const traded = signSession({ id: '12345', role: 'r-1' }, KEY, HOUR, later, exp);

        assert.equal(verifySession(traded, KEY, later).exp, exp);
        assert.throws(() => verifySession(traded, KEY, new Date(NOW.getTime() + HOUR)), /expired/u);
    });

    it('refuses a token signed with another key, or changed after it was signed', () => {
        const token = signSession({ id: '12345' }, KEY, HOUR, NOW);
        const [ header, , signature ] = token.split('.');
        const claims = Buffer.from(JSON.stringify({ exp: 9_999_999_999, sub: 'someone-else' })).toString('base64url');

        assert.throws(() => verifySession(signSession({ id: '12345' }, sessionKeyFrom('other'), HOUR, NOW), KEY, NOW), /bad_signature/u);
        assert.throws(() => verifySession(`${header}.${claims}.${signature}`, KEY, NOW), /bad_signature/u);
    });

    it('refuses what is not a session token', () => {
        const rs256 = `${Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'hospital/key' })).toString('base64url')}.e30.x`;

        assert.throws(() => verifySession('nonsense', KEY, NOW), /malformed/u);
        assert.throws(() => verifySession(rs256, KEY, NOW), /unsupported_algorithm/u);
    });

    it('is told from the hospital issuer\'s tokens by its header', () => {
        assert.equal(isSessionToken(signSession({ id: '12345' }, KEY, HOUR, NOW)), true);
        assert.equal(isSessionToken(`${Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'hospital/key' })).toString('base64url')}.e30.x`), false);
        assert.equal(isSessionToken('nonsense'), false);
    });
});
