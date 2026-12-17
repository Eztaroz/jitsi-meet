import { v4 as uuidv4 } from 'uuid';

import { Participant } from '../../helpers/Participant';
import { setTestProperties } from '../../helpers/TestProperties';
import {
    coordinatorUnavailableReason,
    coordinatorWithRole,
    getAudit,
    giveRole,
    screenUrl,
    withdrawRole
} from '../../helpers/coordinator';
import { joinMuc } from '../../helpers/joinMuc';
import { generateToken } from '../../helpers/token';

setTestProperties(__filename, {
    description: 'A coordinator who holds several roles signs in with a token from the hospital\'s issuer and is asked \
which role to work in; the header then shows the role as a chip that lists the roles and switches to another without \
signing in again. Choosing and switching are in the audit log as entries of their own. A role taken away sends the \
coordinator back to the choice, with a message. A coordinator who holds one role goes straight to the board, and one who \
holds none sees the page that says no access was granted. Skipped unless the deployment is the JWT variant of the \
recorder bot\'s test deployment with the coordinator service on top of it.',
    usesBrowsers: [ 'p1' ]
});

describe('Coordinator: working in a role', () => {
    const several = `coordinator-${uuidv4()}`;
    const single = `coordinator-${uuidv4()}`;
    const none = `coordinator-${uuidv4()}`;
    const second = `Second role ${uuidv4()}`;
    let screen: Participant;

    const find = (selector: string) => screen.driver.$(selector);

    /**
     * Signs in with a token of the hospital's issuer, in a tab that holds no earlier sign-in.
     *
     * @param {string} id - The coordinator's staff id.
     * @returns {Promise<void>}
     */
    async function signIn(id: string) {
        await screen.driver.url(screenUrl());
        await screen.driver.execute(() => window.sessionStorage.clear());
        await screen.driver.url(screenUrl());
        await (await find('#signin-token')).setValue(generateToken({
            displayName: 'ผู้ประสานงาน บทบาท',
            userClaims: { hospital_role: 'coordinator', id }
        }).jwt);
        await (await find('#signin-submit')).click();
    }

    it('setup', async () => {
        const unavailable = coordinatorUnavailableReason();

        if (unavailable) {
            ctx.skipSuiteTests = unavailable;

            return;
        }

        coordinatorWithRole(several);
        giveRole(several, second);
        coordinatorWithRole(single);

        // An account with no role: the role the access migration gives is taken from it.
        coordinatorWithRole(none);
        withdrawRole(none, 'all-centers-and-stages');

        screen = await joinMuc({ name: 'p1', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
    });

    it('asks a coordinator with several roles to choose one, and then shows the board and the role in the header', async () => {
        await signIn(several);
        await (await find('#role-picker')).waitForDisplayed({ timeout: 10_000 });
        expect(await (await find('#board')).isDisplayed()).toBe(false);
        expect((await screen.driver.$$('#picker-list button')).length).toBe(2);

        await (await find(`#picker-list button[data-role="${second}"]`)).click();
        await (await find('#board')).waitForDisplayed({ timeout: 10_000 });
        expect(await (await find('#role-chip-name')).getText()).toBe(second);
    });

    it('switches the role from the header without signing in again', async () => {
        await (await find('#role-chip')).click();
        await (await find('#role-pop')).waitForDisplayed({ timeout: 10_000 });
        await (await find('#role-pop button[data-role="all-centers-and-stages"]')).click();
        await screen.driver.waitUntil(async () => await (await find('#role-chip-name')).getText() === 'All centers and stages',
            { timeoutMsg: 'the chip does not show the new role' });
        expect(await (await find('#board')).isDisplayed()).toBe(true);
    });

    it('records choosing and switching in the audit log', async () => {
        const entries = (await getAudit()).filter(e => e.kind === 'role' && e.issuer === several);

        expect(entries.map(e => e.action).reverse()).toEqual([ 'choose', 'switch' ]);
    });

    it('sends the coordinator back to the choice, with a message, when the role in use is taken away', async () => {
        withdrawRole(several, 'all-centers-and-stages');
        await (await find('#role-picker')).waitForDisplayed({ timeout: 15_000 });
        expect(await (await find('#picker-message')).isDisplayed()).toBe(true);
        expect((await screen.driver.$$('#picker-list button')).length).toBe(1);
    });

    it('goes straight to the board for a coordinator with one role', async () => {
        await signIn(single);
        await (await find('#board')).waitForDisplayed({ timeout: 10_000 });
        expect(await (await find('#role-picker')).isDisplayed()).toBe(false);
    });

    it('says no access was granted to a coordinator with no role', async () => {
        await signIn(none);
        await (await find('#no-access')).waitForDisplayed({ timeout: 10_000 });
        expect(await (await find('#board')).isDisplayed()).toBe(false);
        expect(await (await find('#no-access-admin')).isDisplayed()).toBe(false);
    });
});
