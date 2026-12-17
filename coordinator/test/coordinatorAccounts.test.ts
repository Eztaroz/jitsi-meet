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

    describe('administrators', () => {
        const entries = (s: Store) => s.audit(50).filter(e => e.kind === 'account');

        it('makes an account an administrator and takes the flag away, and lists who administers', () => {
            const s = open();

            runCoordinatorAccounts(s, [ 'add', '12345', 'สมชาย' ], T0);
            runCoordinatorAccounts(s, [ 'add', '00042' ], T0);
            assert.equal(s.coordinatorAccount('12345')?.administrator, undefined);
            assert.deepEqual(runCoordinatorAccounts(s, [ 'admin', '12345' ], T0),
                { ok: true, text: '12345 is now an administrator.\n' });
            assert.equal(s.coordinatorAccount('12345')?.administrator, true);
            assert.match(runCoordinatorAccounts(s, [ 'list' ]).text, /^00042\t-\t.*\n12345\tสมชาย\t.*\tadministrator\n$/u);
            assert.deepEqual(runCoordinatorAccounts(s, [ 'admin', '12345' ], T0),
                { ok: true, text: '12345 is already an administrator; nothing changed.\n' });
            assert.deepEqual(runCoordinatorAccounts(s, [ 'unadmin', '12345' ], T0).ok, true);
            assert.equal(s.coordinatorAccount('12345')?.administrator, undefined);
        });

        it('fails for a staff id with no account', () => {
            const s = open();

            assert.equal(runCoordinatorAccounts(s, [ 'admin', '99999' ], T0).ok, false);
            assert.equal(runCoordinatorAccounts(s, [ 'unadmin', '99999' ], T0).ok, false);
            assert.deepEqual(entries(s), []);
        });

        it('warns when it leaves no administrator, and still does it', () => {
            const s = open();

            runCoordinatorAccounts(s, [ 'add', '1' ], T0);
            runCoordinatorAccounts(s, [ 'add', '2' ], T0);
            runCoordinatorAccounts(s, [ 'admin', '1' ], T0);
            runCoordinatorAccounts(s, [ 'admin', '2' ], T0);

            assert.doesNotMatch(runCoordinatorAccounts(s, [ 'unadmin', '1' ], T0).text, /Warning/u);

            const last = runCoordinatorAccounts(s, [ 'unadmin', '2' ], T0);

            assert.equal(last.ok, true);
            assert.match(last.text, /Warning: no administrator is left/u);
            assert.equal(s.coordinatorAccount('2')?.administrator, undefined);

            // Removing the last administrator leaves none as well.
            runCoordinatorAccounts(s, [ 'admin', '2' ], T0);
            assert.match(runCoordinatorAccounts(s, [ 'remove', '2' ], T0).text, /Warning: no administrator is left/u);
            assert.equal(s.coordinatorAccount('2'), undefined);
        });

        it('audits add, remove, admin and unadmin as the command line, with before and after', () => {
            const s = open();
            const at = (minutes: number) => new Date(T0.getTime() + (minutes * 60_000));

            runCoordinatorAccounts(s, [ 'add', '12345', 'สมชาย' ], at(0));
            runCoordinatorAccounts(s, [ 'admin', '12345' ], at(1));
            runCoordinatorAccounts(s, [ 'unadmin', '12345' ], at(2));
            runCoordinatorAccounts(s, [ 'remove', '12345' ], at(3));

            // What changed nothing is not an entry.
            runCoordinatorAccounts(s, [ 'add', '12345' ], at(4));
            runCoordinatorAccounts(s, [ 'add', '12345' ], at(5));
            runCoordinatorAccounts(s, [ 'unadmin', '12345' ], at(6));

            assert.deepEqual(entries(s).filter(e => e.at < at(4)).map(e => [ e.action, e.issuer, e.target, e.before, e.after ]), [
                [ 'remove', 'command-line', '12345', { administrator: false, name: 'สมชาย' }, null ],
                [ 'unadmin', 'command-line', '12345', { administrator: true, name: 'สมชาย' }, { administrator: false, name: 'สมชาย' } ],
                [ 'admin', 'command-line', '12345', { administrator: false, name: 'สมชาย' }, { administrator: true, name: 'สมชาย' } ],
                [ 'add', 'command-line', '12345', null, { administrator: false, name: 'สมชาย' } ]
            ]);
            assert.equal(entries(s).filter(e => e.at >= at(4)).length, 1);
        });
    });
});
