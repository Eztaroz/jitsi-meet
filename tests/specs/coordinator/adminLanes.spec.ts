import { v4 as uuidv4 } from 'uuid';

import { Participant } from '../../helpers/Participant';
import { setTestProperties } from '../../helpers/TestProperties';
import {
    accountsCommand,
    adminUrl,
    coordinatorUnavailableReason,
    coordinatorWithRole,
    offersSso,
    screenUrl,
    sessionTokenOf
} from '../../helpers/coordinator';
import { joinMuc } from '../../helpers/joinMuc';
import { generateToken } from '../../helpers/token';

setTestProperties(__filename, {
    description: 'The Layout tab of the admin page, pathways as lanes: an administrator moves a stage one place later in \
the first center\'s `default` pathway with the ▶ button, saves it, and the coordinator\'s screen shows the two stages in \
the new order after a reload, with no restart of the service; the lane is then put back. Skipped unless the coordinator \
service signs coordinators in through AuthMedPSU, the test can run the accounts command in its container, and the \
deployment has a center whose default pathway has two stages between waiting and done.',
    usesBrowsers: [ 'p1', 'p2' ]
});

describe('Coordinator: pathway lanes in the Layout tab', () => {
    const administrator = `admin-${uuidv4()}`;
    let admin: Participant;
    let screen: Participant;
    let moved: [string, string] | undefined;

    const laneStages = async () => await admin.driver.execute(() => Array.from(
        document.querySelectorAll('#layout-pathways .lane[data-pathway="default"] .stage-box')).map(b => (b as HTMLElement).dataset.stage));
    const boardStages = async () => await screen.driver.execute(() => Array.from(
        document.querySelectorAll('#board .queue[data-stage]')).map(c => (c as HTMLElement).dataset.stage));
    const save = async () => {
        await (await admin.driver.$('#layout-review-open')).click();
        await (await admin.driver.$('#layout-save')).click();
        await admin.driver.waitUntil(async () => (await (await admin.driver.$('#layout-ok')).getText()).includes('บันทึกแล้ว'),
            { timeoutMsg: 'the page does not say the layout was saved' });
    };
    const openBoard = async () => {
        await screen.driver.url(screenUrl());
        await (await screen.driver.$('#signin-token')).setValue(generateToken({
            displayName: 'ผู้ประสานงาน เส้นทาง',
            userClaims: { hospital_role: 'coordinator', id: coordinatorWithRole(`coordinator-${uuidv4()}`) }
        }).jwt);
        await (await screen.driver.$('#signin-submit')).click();
        await (await screen.driver.$('#board')).waitForDisplayed({ timeout: 10_000 });
    };

    it('setup', async () => {
        const unavailable = coordinatorUnavailableReason();

        if (unavailable) {
            ctx.skipSuiteTests = unavailable;

            return;
        }
        if (!await offersSso()) {
            ctx.skipSuiteTests = 'the coordinator service does not offer the sign-in through AuthMedPSU';

            return;
        }

        accountsCommand('add', administrator, 'ผู้ดูแล เส้นทาง');
        accountsCommand('admin', administrator);

        admin = await joinMuc({ name: 'p1', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        screen = await joinMuc({ name: 'p2', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        await admin.driver.url(adminUrl());
        await admin.driver.execute(t => sessionStorage.setItem('coordinator-token', t),
            sessionTokenOf(administrator, 'ผู้ดูแล เส้นทาง'));
        await admin.driver.url(adminUrl());
        await (await admin.driver.$('#admin')).waitForDisplayed({ timeout: 10_000 });
        await (await admin.driver.$('#tab-layout')).click();
        await (await admin.driver.$('#layout-pathways .lane[data-pathway="default"]')).waitForDisplayed({ timeout: 10_000 });
    });

    it('moves a stage one place later with ▶ and saves the lane', async () => {
        const before = await laneStages();
        // The first stage between waiting and done that has another between it and done.
        const at = before.findIndex((_s, i) => i >= 1 && i <= before.length - 3);

        if (at < 0) {
            ctx.skipSuiteTests = 'the default pathway of the first center has fewer than two stages between waiting and done';

            return;
        }
        moved = [ before[at] as string, before[at + 1] as string ];
        await (await admin.driver.$(`#layout-pathways .lane[data-pathway="default"] .stage-box[data-stage="${moved[0]}"] .move-right`)).click();

        const after = await laneStages();

        expect(after[at]).toBe(moved[1]);
        expect(after[at + 1]).toBe(moved[0]);
        await save();
    });

    it('shows the two stages in the new order on the coordinator\'s screen', async () => {
        await openBoard();
        await screen.driver.waitUntil(async () => {
            const order = await boardStages();

            return moved !== undefined && order.indexOf(moved[1]) >= 0 && order.indexOf(moved[1]) < order.indexOf(moved[0]);
        }, { timeoutMsg: 'the board does not show the moved stage after the stage that was after it' });
    });

    after(async () => {
        try {
            if (moved) {
                // Put the lane back: move the stage that moved forward one place earlier.
                await (await admin.driver.$(`#layout-pathways .lane[data-pathway="default"] .stage-box[data-stage="${moved[1]}"] .move-left`)).click();
                await save();
            }
            accountsCommand('remove', administrator);
        } catch {
            // Not there: nothing to clean.
        }
    });
});
