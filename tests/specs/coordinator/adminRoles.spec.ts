import { v4 as uuidv4 } from 'uuid';

import { Participant } from '../../helpers/Participant';
import { setTestProperties } from '../../helpers/TestProperties';
import {
    accountsCommand,
    adminUrl,
    coordinatorUnavailableReason,
    offersSso,
    screenUrl,
    sessionTokenOf
} from '../../helpers/coordinator';
import { joinMuc } from '../../helpers/joinMuc';
import { generateToken } from '../../helpers/token';

setTestProperties(__filename, {
    description: 'The Roles tab of the admin page: an administrator makes a role, finds Acting ticking Viewing and \
Viewing unticking Acting, sees the preview grid follow, refuses an empty name, saves, gives the role to an account in its \
drawer, and the account then signs in to the screen with the hospital issuer\'s token and works in it. Deleting the role \
asks first, naming its holder, and sends the account back to the choice. Skipped unless the coordinator service signs \
coordinators in through AuthMedPSU and the test can run the accounts command in its container.',
    usesBrowsers: [ 'p1', 'p2' ]
});

describe('Coordinator: the Roles tab', () => {
    const administrator = `admin-${uuidv4()}`;
    const holder = `holder-${uuidv4()}`;
    const roleName = `Role ${uuidv4()}`;
    let admin: Participant;
    let screen: Participant;

    /**
     * Reads the text of an element once it shows.
     *
     * @param {Participant} page - The page.
     * @param {string} selector - The element.
     * @returns {Promise<string>}
     */
    async function textOf(page: Participant, selector: string) {
        const element = await page.driver.$(selector);

        await element.waitForDisplayed({ timeout: 10_000 });

        return await element.getText();
    }

    /**
     * Finds a checkbox of the editor.
     *
     * @param {string} scope - `viewing` or `acting`.
     * @param {string} kind - `centers` or `stages`.
     * @param {string} id - The center or stage.
     * @returns {Promise<WebdriverIO.Element>}
     */
    function box(scope: string, kind: string, id: string) {
        return admin.driver.$(`input[data-scope="${scope}"][data-kind="${kind}"][data-id="${id}"]`);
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

        accountsCommand('add', administrator, 'ผู้ดูแล บทบาท');
        accountsCommand('admin', administrator);
        accountsCommand('add', holder, 'ผู้ถือบทบาท');

        admin = await joinMuc({ name: 'p1', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        screen = await joinMuc({ name: 'p2', token: generateToken({ displayName: 'y' }) }, { roomName: `scratch-${uuidv4()}` });
        await admin.driver.url(adminUrl());
        await admin.driver.execute(t => sessionStorage.setItem('coordinator-token', t),
            sessionTokenOf(administrator, 'ผู้ดูแล บทบาท'));
        await admin.driver.url(adminUrl());
        await (await admin.driver.$('#admin')).waitForDisplayed({ timeout: 10_000 });
        await (await admin.driver.$('#tab-roles')).click();
    });

    it('refuses a role with no name, and says why', async () => {
        await (await admin.driver.$('#role-new')).click();
        await (await admin.driver.$('#role-save')).click();
        expect(await textOf(admin, '#role-error')).toContain('ต้องตั้งชื่อบทบาท');
    });

    it('ticks Viewing when Acting is ticked, unticks Acting when Viewing is unticked, and draws the preview', async () => {
        const [ center ] = await admin.driver.$$('input[data-scope="viewing"][data-kind="centers"]');
        const [ stage ] = await admin.driver.$$('input[data-scope="viewing"][data-kind="stages"]');
        const centerId = await center?.getAttribute('data-id') ?? '';
        const stageId = await stage?.getAttribute('data-id') ?? '';

        await (await box('acting', 'centers', centerId)).click();
        await (await box('acting', 'stages', stageId)).click();
        expect(await (await box('viewing', 'centers', centerId)).isSelected()).toBe(true);
        expect(await (await box('viewing', 'stages', stageId)).isSelected()).toBe(true);
        expect(await (await admin.driver.$(`#role-preview td[data-center="${centerId}"][data-stage="${stageId}"]`))
            .getAttribute('data-state')).toBe('acted');

        await (await box('viewing', 'stages', stageId)).click();
        expect(await (await box('acting', 'stages', stageId)).isSelected()).toBe(false);
        expect(await (await admin.driver.$(`#role-preview td[data-center="${centerId}"][data-stage="${stageId}"]`))
            .getAttribute('data-state')).toBe('none');

        // Leave the role seeing and acting on that one center and stage.
        await (await box('acting', 'stages', stageId)).click();
    });

    it('saves the role with the account that holds it, and lists it with its holders counted', async () => {
        await admin.driver.$('#role-name').setValue(roleName);
        await (await admin.driver.$(`#role-holders input[data-holder="${holder}"]`)).click();
        await (await admin.driver.$('#role-save')).click();
        await (await admin.driver.$('#role-editor')).waitForDisplayed({ reverse: true, timeout: 10_000 });
        await admin.driver.waitUntil(async () => (await textOf(admin, '#roles-rows')).includes(roleName),
            { timeoutMsg: 'the list does not show the new role' });
        expect(await textOf(admin, '#roles-rows')).toContain('1 บัญชี');
    });

    it('refuses a name another role has', async () => {
        await (await admin.driver.$('#role-new')).click();
        await admin.driver.$('#role-name').setValue(roleName);
        await (await admin.driver.$('#role-save')).click();
        expect(await textOf(admin, '#role-error')).toContain('มีบทบาทชื่อนี้อยู่แล้ว');
        await (await admin.driver.$('#role-back')).click();
    });

    it('shows the role in the account\'s drawer and in the Accounts table', async () => {
        await (await admin.driver.$('#tab-accounts')).click();
        await admin.driver.$('#accounts-search').setValue(holder);
        await admin.driver.waitUntil(async () => (await textOf(admin, '#accounts-rows')).includes(roleName),
            { timeoutMsg: 'the Accounts table does not show the role held' });
        await (await admin.driver.$(`#accounts-rows tr[data-staff-id="${holder}"] button`)).click();
        await (await admin.driver.$('#drawer')).waitForDisplayed({ timeout: 10_000 });
        expect(await textOf(admin, '#drawer-roles')).toContain(roleName);
        expect(await textOf(admin, '#drawer-roles')).toContain('เห็น:');
        await (await admin.driver.$('#drawer-close')).click();
    });

    it('lets the account sign in to the screen and work in the role', async () => {
        await screen.driver.url(screenUrl());
        await screen.driver.execute(() => window.sessionStorage.clear());
        await screen.driver.url(screenUrl());
        await (await screen.driver.$('#signin-token')).setValue(generateToken({
            displayName: 'ผู้ถือบทบาท',
            userClaims: { hospital_role: 'coordinator', id: holder }
        }).jwt);
        await (await screen.driver.$('#signin-submit')).click();
        await (await screen.driver.$('#board')).waitForDisplayed({ timeout: 10_000 });
        expect(await (await screen.driver.$('#role-chip-name')).getText()).toBe(roleName);
    });

    it('asks before deleting a held role, naming its holder, and sends the account back to the choice', async () => {
        await (await admin.driver.$('#tab-roles')).click();
        await (await admin.driver.$(`#roles-rows tr td button=${roleName}`)).click();
        await (await admin.driver.$('#role-delete-open')).click();
        expect(await textOf(admin, '#role-delete-text')).toContain(holder);
        await (await admin.driver.$('#role-delete-yes')).click();
        await admin.driver.waitUntil(async () => !(await (await admin.driver.$('#roles-rows')).getText()).includes(roleName),
            { timeoutMsg: 'the deleted role is still listed' });
        await screen.driver.waitUntil(async () => !(await (await screen.driver.$('#board')).isDisplayed()),
            { timeout: 20_000, timeoutMsg: 'the screen does not leave the role that was deleted' });
    });

    it('lists the changes in History, with the access before and after', async () => {
        await (await admin.driver.$('#tab-history')).click();

        const rows = await admin.driver.$('#history-rows');

        await admin.driver.waitUntil(async () => (await rows.getText()).includes(roleName),
            { timeoutMsg: 'History does not list the role changes' });
        expect(await rows.getText()).toContain('สร้างบทบาท');
        expect(await rows.getText()).toContain('ลบบทบาท');
    });

    after(() => {
        for (const id of [ administrator, holder ]) {
            try {
                accountsCommand('remove', id);
            } catch {
                // Not there: nothing to clean.
            }
        }
    });
});
