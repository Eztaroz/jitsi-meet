import { v4 as uuidv4 } from 'uuid';

import { Participant } from '../../helpers/Participant';
import { setTestProperties } from '../../helpers/TestProperties';
import {
    accountsCommand,
    coordinatorUnavailableReason,
    coordinatorWithRole,
    offersSso,
    screenUrl,
    sessionTokenOf
} from '../../helpers/coordinator';
import { joinMuc } from '../../helpers/joinMuc';
import { generateToken } from '../../helpers/token';

setTestProperties(__filename, {
    description: 'An administrator is made from the accounts command line, which audits it as the command line. The \
screen shows the "จัดการระบบ" button in its header to that administrator and not to a coordinator who is not one; the \
button opens the admin page in a new tab on the same session, and its History tab lists the command line\'s change \
with before and after. Skipped unless the coordinator service signs coordinators in through AuthMedPSU, so that it \
gives session tokens, and the test can run the accounts command in its container.',
    usesBrowsers: [ 'p1' ]
});

describe('Coordinator: the admin page', () => {
    const administrator = `admin-${uuidv4()}`;
    const plain = `plain-${uuidv4()}`;
    let screen: Participant;

    /**
     * Opens the screen with a session token, as the sign-in through AuthMedPSU leaves it in the tab.
     *
     * @param {string} token - The session token.
     * @returns {Promise<void>}
     */
    async function openScreenAs(token: string) {
        await screen.driver.url(screenUrl());
        await screen.driver.execute(t => sessionStorage.setItem('coordinator-token', t), token);
        await screen.driver.url(screenUrl());
        await (await screen.driver.$('#board')).waitForDisplayed({ timeout: 10_000 });
    }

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

        accountsCommand('add', administrator, 'ผู้ดูแล ทดสอบ');
        accountsCommand('add', plain, 'ผู้ประสานงาน ทดสอบ');

        // The screen opens on a role: each account holds the one role the access migration gives.
        coordinatorWithRole(administrator);
        coordinatorWithRole(plain);
        expect(accountsCommand('admin', administrator)).toContain('is now an administrator');

        screen = await joinMuc({ name: 'p1', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
    });

    it('shows no admin button to a coordinator who is not an administrator', async () => {
        await openScreenAs(sessionTokenOf(plain, 'ผู้ประสานงาน ทดสอบ'));
        expect(await (await screen.driver.$('#admin-open')).isDisplayed()).toBe(false);
    });

    it('shows the admin button to an administrator, and opens the admin page in a new tab', async () => {
        await openScreenAs(sessionTokenOf(administrator, 'ผู้ดูแล ทดสอบ'));

        const button = await screen.driver.$('#admin-open');

        await button.waitForDisplayed({ timeout: 10_000 });
        expect(await button.getText()).toBe('จัดการระบบ');

        const before = await screen.driver.getWindowHandles();

        await button.click();
        await screen.driver.waitUntil(async () => (await screen.driver.getWindowHandles()).length === before.length + 1,
            { timeoutMsg: 'the admin page did not open in a new tab' });

        const opened = (await screen.driver.getWindowHandles()).find(h => !before.includes(h)) ?? '';

        await screen.driver.switchToWindow(opened);
        await (await screen.driver.$('#admin')).waitForDisplayed({ timeout: 10_000 });
        expect(await (await screen.driver.$('#who-name')).getText()).toBe('ผู้ดูแล ทดสอบ');
    });

    it('lists the command line\'s change in the History tab', async () => {
        await (await screen.driver.$('#tab-history')).click();

        const rows = await screen.driver.$('#history-rows');

        await screen.driver.waitUntil(async () => (await rows.getText()).includes(administrator),
            { timeoutMsg: 'History does not list the change' });

        const text = await rows.getText();

        expect(text).toContain('บรรทัดคำสั่ง');
        expect(text).toContain('ตั้งเป็นผู้ดูแลระบบ');
    });

    it('says the other tabs are coming', async () => {
        await (await screen.driver.$('#tab-roles')).click();
        expect(await (await screen.driver.$('#panel-roles')).getText()).toContain('กำลังจะมา');
    });

    it('refuses the next request once the flag is taken away', async () => {
        accountsCommand('unadmin', administrator);
        await (await screen.driver.$('#tab-history')).click();
        await (await screen.driver.$('#refused')).waitForDisplayed({ timeout: 10_000 });
        expect(await (await screen.driver.$('#refused-text')).getText()).toContain('ไม่ใช่ผู้ดูแลระบบ');
    });

    after(() => {
        for (const id of [ administrator, plain ]) {
            try {
                accountsCommand('remove', id);
            } catch {
                // Not there: nothing to clean.
            }
        }
    });
});
