import { v4 as uuidv4 } from 'uuid';

import { Participant } from '../../helpers/Participant';
import { setTestProperties } from '../../helpers/TestProperties';
import {
    accountsCommand,
    adminUrl,
    coordinatorUnavailableReason,
    coordinatorWithRole,
    offersSso,
    openEncounterPanel,
    postEncounter,
    screenUrl,
    sessionTokenOf
} from '../../helpers/coordinator';
import { joinMuc } from '../../helpers/joinMuc';
import { uniqueHn } from '../../helpers/recorderBot';
import { generateToken } from '../../helpers/token';

setTestProperties(__filename, {
    description: 'The waiting videos of the Layout tab: an administrator adds a video to the list (id, title, file path), \
saves it, and the coordinator\'s screen offers it in an encounter\'s panel after the next refresh, with no restart of the \
service. The video is then removed again, which the page allows because nothing uses it. Skipped unless the coordinator \
service signs coordinators in through AuthMedPSU and the test can run the accounts command in its container.',
    usesBrowsers: [ 'p1', 'p2' ]
});

describe('Coordinator: waiting videos in the Layout tab', () => {
    const administrator = `admin-${uuidv4()}`;
    const video = `e2e${uuidv4().slice(0, 8)}`;
    let admin: Participant;
    let encounterId: string;
    let screen: Participant;

    const save = async () => {
        await (await admin.driver.$('#layout-review-open')).click();
        await (await admin.driver.$('#layout-save')).click();
        await admin.driver.waitUntil(async () => (await (await admin.driver.$('#layout-ok')).getText()).includes('บันทึกแล้ว'),
            { timeoutMsg: 'the page does not say the layout was saved' });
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

        accountsCommand('add', administrator, 'ผู้ดูแล วิดีโอ');
        accountsCommand('admin', administrator);
        encounterId = (await postEncounter(uniqueHn('LAYVID'))).body.id;

        admin = await joinMuc({ name: 'p1', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        await admin.driver.url(adminUrl());
        await admin.driver.execute(t => sessionStorage.setItem('coordinator-token', t),
            sessionTokenOf(administrator, 'ผู้ดูแล วิดีโอ'));
        await admin.driver.url(adminUrl());
        await (await admin.driver.$('#admin')).waitForDisplayed({ timeout: 10_000 });
        await (await admin.driver.$('#tab-layout')).click();
        await (await admin.driver.$('#layout-centers button[data-center]')).waitForDisplayed({ timeout: 10_000 });
        await (await admin.driver.$('[data-sub="videos"]')).click();
    });

    it('adds a video to the list and saves it', async () => {
        await (await admin.driver.$('#layout-add-video')).click();

        const row = await admin.driver.$('#layout-video-rows tr.new');

        await row.$('.f-id').setValue(video);
        await row.$('.f-title').setValue('วิดีโอทดสอบ');
        await row.$('.f-file').setValue('videos/e2e-test.mp4');
        await save();
        expect(await (await admin.driver.$(`#layout-video-rows tr[data-id="${video}"]`)).isExisting()).toBe(true);
    });

    it('offers the video on the screen without a restart', async () => {
        screen = await joinMuc({ name: 'p2', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        await screen.driver.url(screenUrl());
        await (await screen.driver.$('#signin-token')).setValue(generateToken({
            displayName: 'ผู้ประสานงาน วิดีโอ',
            userClaims: { hospital_role: 'coordinator', id: coordinatorWithRole(`coordinator-${uuidv4()}`) }
        }).jwt);
        await (await screen.driver.$('#signin-submit')).click();
        await (await screen.driver.$('#board')).waitForDisplayed({ timeout: 10_000 });
        await openEncounterPanel(screen, encounterId);
        await (await screen.driver.$(`.sheet .video-list [data-video="${video}"]`))
            .waitForExist({ timeout: 15_000, timeoutMsg: 'the encounter panel does not offer the new video' });
    });

    it('removes the video again, as nothing uses it', async () => {
        await (await admin.driver.$(`#layout-video-rows tr[data-id="${video}"] .remove`)).click();
        await save();
        expect(await (await admin.driver.$(`#layout-video-rows tr[data-id="${video}"]`)).isExisting()).toBe(false);
    });

    after(() => {
        try {
            accountsCommand('remove', administrator);
        } catch {
            // Not there: nothing to clean.
        }
    });
});
