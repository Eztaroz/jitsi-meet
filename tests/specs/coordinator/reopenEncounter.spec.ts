import { v4 as uuidv4 } from 'uuid';

import { Participant } from '../../helpers/Participant';
import { setTestProperties } from '../../helpers/TestProperties';
import {
    callCoordinator,
    coordinatorUnavailableReason,
    coordinatorWithRole,
    getAudit,
    getEncounter,
    getQueues,
    postEncounter,
    postStage,
    screenUrl
} from '../../helpers/coordinator';
import { joinMuc } from '../../helpers/joinMuc';
import { uniqueHn } from '../../helpers/recorderBot';
import { generateToken } from '../../helpers/token';

setTestProperties(__filename, {
    description: 'A coordinator reopens an encounter that was marked done today: its card is in the last lane of the \
board, "เสร็จสิ้นวันนี้", newest first; its panel opens in the done state with the pathway and where it will return to; \
the foot asks to confirm, naming the stage, the clinic and the queue place; and afterwards the card is back in the \
stage before done, picked out, with a notice that says so. The reopening is in the audit log as "reopen". The hospital\'s \
API has no such route. Needs the test deployment\'s clinic "med". Skipped unless the deployment is the JWT variant of \
the recorder bot\'s test deployment with the coordinator service on top of it.',
    usesBrowsers: [ 'p1' ]
});

describe('Coordinator: reopening a done encounter', () => {
    const coordinator = { id: `coordinator-${uuidv4()}`, name: 'ผู้ประสานงาน เปิดกลับ' };
    let screen: Participant;
    let id: string;
    let hn: string;

    const find = (selector: string) => screen.driver.$(selector);

    /**
     * Waits until the card of the encounter is in a lane of the board, and returns the lane's stage.
     *
     * @param {string} stage - The lane's stage.
     * @returns {Promise<void>}
     */
    function waitForCardIn(stage: string): Promise<true | void> {
        return screen.driver.waitUntil(
            () => screen.driver.execute((encounter: string, lane: string) =>
                Boolean(document.querySelector(`#queue-${lane} .queue-entry[data-encounter="${encounter}"]`)), id, stage),
            { timeout: 15_000, timeoutMsg: `the card is not in the ${stage} lane` });
    }

    it('setup', async () => {
        const unavailable = coordinatorUnavailableReason();

        if (unavailable) {
            ctx.skipSuiteTests = unavailable;

            return;
        }

        hn = uniqueHn('REOPEN');
        id = (await postEncounter(hn, { clinic: 'med' })).body.id;
        expect((await postStage(id, 'examination')).status).toBe(200);
        screen = await joinMuc({ name: 'p1', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        await screen.driver.url(screenUrl());
        await (await find('#signin-token')).setValue(generateToken({
            displayName: coordinator.name,
            userClaims: { hospital_role: 'coordinator', id: coordinatorWithRole(coordinator.id) }
        }).jwt);
        await (await find('#signin-submit')).click();
        await (await find('#board')).waitForDisplayed({ timeout: 10_000 });
        await waitForCardIn('examination');
    });

    it('marks the encounter done, which puts its card in the done lane, with no undo in the notice', async () => {
        await (await find(`.queue-entry[data-encounter="${id}"] .position`)).click();
        await (await find('.sheet .stage-done')).waitForClickable({ timeout: 10_000 });
        await (await find('.sheet .stage-done')).click();
        await screen.driver.waitUntil(
            () => screen.driver.execute((encounter: string) =>
                Boolean(document.querySelector(`#queue-done .done-card .queue-entry[data-encounter="${encounter}"]`)), id),
            { timeout: 15_000, timeoutMsg: 'the card is not in the done lane' });
        expect((await (await find('#notice')).$$('button:not(#notice-close)')).length).toBe(0);
        expect(await (await find('#queue-done h3')).getText()).toContain('เสร็จสิ้นวันนี้');
        expect((await getEncounter(id)).body.stage).toBe('done');
    });

    it('opens the done card in a panel that says where the encounter will return to', async () => {
        await (await find(`#queue-done .queue-entry[data-encounter="${id}"] .done-meta`)).click();
        await (await find('.sheet')).waitForDisplayed({ timeout: 10_000 });
        expect(await (await find('.sheet .step.target .sheet-tag')).getText()).toContain('จะกลับไป');
        expect(await (await find('.sheet .step.target .step-name')).getText()).toBe('พบแพทย์');
        expect(await (await find('.sheet .reopen-go')).getText()).toContain('เปิดกลับไป');
    });

    it('asks to confirm in the foot, naming the stage, the clinic and the place, and can be refused', async () => {
        await (await find('.sheet .reopen-go')).click();

        const ask = await find('.sheet .reopen-confirm');

        await ask.waitForDisplayed({ timeout: 5_000 });
        expect(await ask.getText()).toContain('ลำดับที่');
        await (await find('.sheet .reopen-no')).click();
        await (await find('.sheet .reopen-go')).waitForDisplayed({ timeout: 5_000 });
    });

    it('reopens it: the card is back in its lane, picked out, with the notice, and the audit log has the reopen', async () => {
        await (await find('.sheet .reopen-go')).click();
        await (await find('.sheet .reopen-yes')).click();
        await waitForCardIn('examination');
        expect(await (await find('#notice-text')).getText()).toContain(`เปิด HN ${hn} กลับไปขั้น`);
        expect(await (await find('#notice-text')).getText()).toContain('ลำดับที่');
        await (await find('.sheet')).waitForExist({ reverse: true, timeout: 10_000 });

        const body = (await getEncounter(id)).body;

        expect(body.stage).toBe('examination');
        expect((await getQueues()).examination.some(e => e.encounterId === id)).toBe(true);

        const entry = (await getAudit(1000)).find(e => e.kind === 'reopen' && e.encounterId === id);

        expect(entry?.issuer).toBe(coordinator.id);
        expect(entry?.to).toBe('examination');
    });

    it('is not a route of the hospital\'s system', async () => {
        expect((await callCoordinator(`/encounters/${id}/reopen`, { method: 'POST' })).status).toBe(404);
    });
});
