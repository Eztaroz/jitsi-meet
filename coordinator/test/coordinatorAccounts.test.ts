import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { runCoordinatorAccounts } from '../src/coordinatorAccounts.ts';
import { Store } from '../src/store.ts';

const T0 = new Date('2030-01-01T08:00:00Z');

describe('the command that keeps the coordinator accounts', () => {
    let store: Store | undefined;
    const open = () => {
        store = new Store(mkdtempSync(join(tmpdir(), 'accounts-')));

        return store;
    };

    afterEach(() => store?.close());

    it('adds a staff id with a name, once, and lists it', () => {
        const s = open();

        assert.deepEqual(runCoordinatorAccounts(s, [ 'add', '12345', 'สมชาย', 'ใจดี' ], T0),
            { ok: true, text: 'Added 12345: they can sign in to the coordinator screen.\n' });
        assert.deepEqual(runCoordinatorAccounts(s, [ 'add', '12345' ], T0),
            { ok: true, text: '12345 already has an account; nothing changed.\n' });
        assert.deepEqual(runCoordinatorAccounts(s, [ 'list' ]),
            { ok: true, text: '12345\tสมชาย ใจดี\tadded 2030-01-01T08:00:00.000Z\tnever signed in\n' });
    });

    it('removes a staff id, and fails for one it does not have', () => {
        const s = open();

        runCoordinatorAccounts(s, [ 'add', '12345' ], T0);
        assert.equal(runCoordinatorAccounts(s, [ 'remove', '12345' ]).ok, true);
        assert.equal(runCoordinatorAccounts(s, [ 'remove', '12345' ]).ok, false);
        assert.deepEqual(runCoordinatorAccounts(s, [ 'list' ]), { ok: true, text: 'No coordinator accounts.\n' });
    });

    it('shows how to use it for anything else, and changes nothing', () => {
        const s = open();

        for (const args of [ [], [ 'add' ], [ 'add', '  ' ], [ 'remove' ], [ 'drop', '12345' ], [ 'list', 'x' ] ]) {
            assert.match(runCoordinatorAccounts(s, args).text, /^Usage:/u);
        }
        assert.deepEqual(s.coordinatorAccounts(), []);
    });
});
