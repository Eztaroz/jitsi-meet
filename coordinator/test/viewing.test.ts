import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Viewing } from '../src/viewing.ts';

const LAYOUT = {
    centers: [
        { clinics: [ { hisCodes: [], id: 'a1', name: 'A1' } ], id: 'c1', name: 'One', stations: [] },
        { clinics: [ { hisCodes: [], id: 'b1', name: 'B1' } ], id: 'c2', name: 'Two', stations: [] }
    ]
};

describe('Viewing', () => {
    const first = new Viewing({ viewing: { centers: [ 'c1' ], stages: [ 'waiting' ] } }, LAYOUT);
    const second = new Viewing({ viewing: { centers: [ 'c2' ], stages: [ 'waiting' ] } }, LAYOUT);

    it('takes the center of an encounter from its clinic, and the first center for one that names neither', () => {
        assert.equal(first.centerOf({ clinic: 'b1' }), 'c2');
        assert.equal(first.centerOf({ center: 'c2' }), 'c2');
        assert.equal(first.centerOf({}), 'c1');
    });

    it('covers an encounter with no center and no clinic in the first center only, not in no one\'s', () => {
        assert.equal(first.covers({ stage: 'waiting' }), true);
        assert.equal(second.covers({ stage: 'waiting' }), false);
    });

    it('leaves a clinic that no center has without a center', () => {
        assert.equal(first.centerOf({ clinic: 'nowhere' }), undefined);
    });
});
