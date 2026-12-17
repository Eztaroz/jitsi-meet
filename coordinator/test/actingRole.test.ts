import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { currentRole, inRole, outsideRole } from '../src/actingRole.ts';

/** The role a timer made by `make` sees when it fires. */
const roleSeenByTimer = (make: (fire: () => void) => void) => inRole('role-a', () => new Promise<string | undefined>(resolve => {
    make(() => resolve(currentRole()));
}));

describe('the role a request acts in', () => {
    it('is kept by a timer made in the request, which is why timers of the service are made outside it', async () => {
        assert.equal(await roleSeenByTimer(fire => void setTimeout(fire, 1)), 'role-a');
    });

    it('is not kept by a timer made outside the role', async () => {
        assert.equal(await roleSeenByTimer(fire => void outsideRole(() => setTimeout(fire, 1))), undefined);
        assert.equal(await roleSeenByTimer(fire => {
            const interval = outsideRole(() => setInterval(() => {
                clearInterval(interval);
                fire();
            }, 1));
        }), undefined);
    });
});
