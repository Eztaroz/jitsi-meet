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
    description: 'The Layout tab of the admin page: an administrator adds a clinic to the first center, sees the draft \
count and the new row in the review, saves it, and the coordinator\'s screen shows the clinic in its clinic bar after a \
reload, with no restart of the service. Skipped unless the coordinator service signs coordinators in through AuthMedPSU, \
the test can run the accounts command in its container, and the deployment has a center.',
    usesBrowsers: [ 'p1', 'p2' ]
});

describe('Coordinator: the Layout tab', () => {
    const administrator = `admin-${uuidv4()}`;
    const clinic = `e2e${uuidv4().slice(0, 8)}`;
    let admin: Participant;
    let screen: Participant;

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

        accountsCommand('add', administrator, 'ผู้ดูแล ผัง');
        accountsCommand('admin', administrator);

        admin = await joinMuc({ name: 'p1', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        await admin.driver.url(adminUrl());
        await admin.driver.execute(t => sessionStorage.setItem('coordinator-token', t),
            sessionTokenOf(administrator, 'ผู้ดูแล ผัง'));
        await admin.driver.url(adminUrl());
        await (await admin.driver.$('#admin')).waitForDisplayed({ timeout: 10_000 });
        await (await admin.driver.$('#tab-layout')).click();
        await (await admin.driver.$('#layout-centers button[data-center]')).waitForDisplayed({ timeout: 10_000 });
    });

    it('collects a new clinic in a draft, shown green, and lists it in the review', async () => {
        await (await admin.driver.$('#layout-add-clinic')).click();

        const row = await admin.driver.$('#layout-clinics tr.new');

        await row.$('.f-id').setValue(clinic);
        await row.$('.f-name').setValue('คลินิกทดสอบ');
        expect(await (await admin.driver.$('#layout-count')).getText()).toContain('1');
        await (await admin.driver.$('#layout-review-open')).click();
        expect(await (await admin.driver.$('#layout-changes')).getText()).toContain('คลินิกทดสอบ');
    });

    it('saves it as a new version of the layout', async () => {
        await (await admin.driver.$('#layout-save')).click();
        await admin.driver.waitUntil(async () => (await (await admin.driver.$('#layout-ok')).getText()).includes('บันทึกแล้ว'),
            { timeoutMsg: 'the page does not say the layout was saved' });
        expect(await (await admin.driver.$(`#layout-clinics tr[data-id="${clinic}"]`)).isExisting()).toBe(true);
    });

    it('shows the clinic on the coordinator\'s screen without a restart', async () => {
        screen = await joinMuc({ name: 'p2', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        await screen.driver.url(screenUrl());
        await (await screen.driver.$('#signin-token')).setValue(generateToken({
            displayName: 'ผู้ประสานงาน ผัง',
            userClaims: { hospital_role: 'coordinator', id: coordinatorWithRole(`coordinator-${uuidv4()}`) }
        }).jwt);
        await (await screen.driver.$('#signin-submit')).click();
        await (await screen.driver.$('#board')).waitForDisplayed({ timeout: 10_000 });
        await (await screen.driver.$(`#clinic-filter button[data-clinic="${clinic}"]`))
            .waitForExist({ timeout: 10_000, timeoutMsg: 'the clinic bar does not show the new clinic' });
    });

    after(() => {
        try {
            accountsCommand('remove', administrator);
        } catch {
            // Not there: nothing to clean.
        }
    });
});
