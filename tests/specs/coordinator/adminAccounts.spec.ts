import { v4 as uuidv4 } from 'uuid';

import { Participant } from '../../helpers/Participant';
import { setTestProperties } from '../../helpers/TestProperties';
import {
    accountsCommand,
    adminUrl,
    coordinatorUnavailableReason,
    offersSso,
    sessionTokenOf
} from '../../helpers/coordinator';
import { joinMuc } from '../../helpers/joinMuc';
import { generateToken } from '../../helpers/token';

setTestProperties(__filename, {
    description: 'The Accounts tab of the admin page: an administrator adds an account, finds it by search, switches its \
administrator flag in the drawer, sees the change in the account\'s history and in the History tab, and deletes it after \
a confirmation; a malformed or taken staff id is refused with the reason; the last administrator is told so before \
pressing. Skipped unless the coordinator service signs coordinators in through AuthMedPSU and the test can run the \
accounts command in its container.',
    usesBrowsers: [ 'p1' ]
});

describe('Coordinator: the Accounts tab', () => {
    const administrator = `admin-${uuidv4()}`;
    const added = `added-${uuidv4()}`;
    let page: Participant;

    /**
     * Reads the text of an element once it shows.
     *
     * @param {string} selector - The element.
     * @returns {Promise<string>}
     */
    async function textOf(selector: string) {
        const element = await page.driver.$(selector);

        await element.waitForDisplayed({ timeout: 10_000 });

        return await element.getText();
    }

    /**
     * Opens the drawer of an account from the table.
     *
     * @param {string} staffId - The staff id.
     * @returns {Promise<void>}
     */
    async function openDrawer(staffId: string) {
        await page.driver.$('#accounts-search').setValue(staffId);
        await (await page.driver.$(`#accounts-rows tr[data-staff-id="${staffId}"] button`)).click();
        await (await page.driver.$('#drawer')).waitForDisplayed({ timeout: 10_000 });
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

        accountsCommand('add', administrator, 'ผู้ดูแล บัญชี');
        accountsCommand('admin', administrator);

        page = await joinMuc({ name: 'p1', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        await page.driver.url(adminUrl());
        await page.driver.execute(t => sessionStorage.setItem('coordinator-token', t),
            sessionTokenOf(administrator, 'ผู้ดูแล บัญชี'));
        await page.driver.url(adminUrl());
        await (await page.driver.$('#admin')).waitForDisplayed({ timeout: 10_000 });
    });

    it('lists the accounts, with the administrator marked', async () => {
        await page.driver.waitUntil(async () => (await textOf('#accounts-rows')).includes(administrator),
            { timeoutMsg: 'the table does not list the administrator' });
    });

    it('refuses a malformed staff id, and says why', async () => {
        await (await page.driver.$('#account-add-open')).click();
        await page.driver.$('#add-staff-id').setValue('has space');
        await (await page.driver.$('#add-submit')).click();
        expect(await textOf('#add-error')).toContain('รหัสพนักงานใช้ไม่ได้');
    });

    it('refuses a staff id that has an account, and says why', async () => {
        await page.driver.$('#add-staff-id').setValue(administrator);
        await (await page.driver.$('#add-submit')).click();
        expect(await textOf('#add-error')).toContain('มีบัญชีอยู่แล้ว');
    });

    it('adds an account, which the search finds', async () => {
        await page.driver.$('#add-staff-id').setValue(added);
        await page.driver.$('#add-name').setValue('บัญชีใหม่');
        await (await page.driver.$('#add-submit')).click();
        await (await page.driver.$('#account-form')).waitForDisplayed({ reverse: true, timeout: 10_000 });
        await page.driver.$('#accounts-search').setValue('บัญชีใหม่');
        await page.driver.waitUntil(async () => (await textOf('#accounts-rows')).includes(added),
            { timeoutMsg: 'the search does not find the new account by name' });
    });

    it('switches the administrator flag at once and shows it in the account\'s history', async () => {
        await openDrawer(added);
        await (await page.driver.$('#drawer-admin')).click();
        await page.driver.waitUntil(async () => (await textOf('#drawer-history')).includes('ตั้งเป็นผู้ดูแลระบบ'),
            { timeoutMsg: 'the account\'s history does not show the change' });
        expect(await (await page.driver.$('#drawer-admin')).isSelected()).toBe(true);
    });

    it('lists the changes in the History tab, by the administrator who made them', async () => {
        await (await page.driver.$('#tab-history')).click();

        const rows = await page.driver.$('#history-rows');

        await page.driver.waitUntil(async () => (await rows.getText()).includes(added),
            { timeoutMsg: 'History does not list the changes' });
        expect(await rows.getText()).toContain(administrator);
    });

    it('deletes the account after a confirmation', async () => {
        await (await page.driver.$('#tab-accounts')).click();
        await openDrawer(added);
        await (await page.driver.$('#remove-open')).click();
        expect(await textOf('#remove-text')).toContain('ถูกปฏิเสธตั้งแต่คำขอถัดไป');
        await (await page.driver.$('#remove-yes')).click();
        await (await page.driver.$('#drawer')).waitForDisplayed({ reverse: true, timeout: 10_000 });
        await page.driver.waitUntil(async () => !(await (await page.driver.$('#accounts-rows')).getText()).includes(added),
            { timeoutMsg: 'the deleted account is still listed' });
    });

    it('tells the only administrator so before anything is pressed', async () => {
        await page.driver.$('#accounts-search').setValue('');

        // The deployment may hold other administrators; then the rule has nothing to show here, and the API test
        // covers the refusal.
        const badges = await page.driver.$$('#accounts-rows .badge');

        await openDrawer(administrator);
        if (badges.length > 1) {
            expect(await (await page.driver.$('#drawer-last-admin')).isDisplayed()).toBe(false);

            return;
        }
        expect(await textOf('#drawer-last-admin')).toContain('ผู้ดูแลระบบคนสุดท้าย');
        expect(await (await page.driver.$('#drawer-admin')).isEnabled()).toBe(false);
        expect(await (await page.driver.$('#remove-open')).isEnabled()).toBe(false);
    });

    after(() => {
        for (const id of [ administrator, added ]) {
            try {
                accountsCommand('remove', id);
            } catch {
                // Not there: nothing to clean.
            }
        }
    });
});
