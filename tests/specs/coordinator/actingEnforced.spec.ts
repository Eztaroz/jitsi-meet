import { v4 as uuidv4 } from 'uuid';

import { Participant } from '../../helpers/Participant';
import { setTestProperties } from '../../helpers/TestProperties';
import {
    callCoordinator,
    coordinatorUnavailableReason,
    coordinatorWithStages,
    getEncounter,
    postEncounter,
    screenUrl
} from '../../helpers/coordinator';
import { joinMuc } from '../../helpers/joinMuc';
import { uniqueHn } from '../../helpers/recorderBot';
import { generateToken } from '../../helpers/token';

setTestProperties(__filename, {
    description: 'A coordinator whose role views waiting and done and acts on nothing keeps the controls in place, \
greyed and locked: pressing the card\'s send-on button says the role\'s name and what it lacks, sends nothing, and the \
lane wears "ดูอย่างเดียว". The panel of the encounter shows a lock alert, and the service answers 403 not_acting to the \
same request made directly. Needs the test deployment\'s clinic "med". Skipped unless the deployment is the JWT variant \
of the recorder bot\'s test deployment with the coordinator service on top of it.',
    usesBrowsers: [ 'p1' ]
});

describe('Coordinator: Acting enforced', () => {
    const coordinator = { id: `coordinator-${uuidv4()}`, name: 'ผู้ประสานงาน ดูอย่างเดียว' };
    const role = `View only ${uuidv4()}`;
    let screen: Participant;
    let encounter: string;

    const find = (selector: string) => screen.driver.$(selector);

    it('setup', async () => {
        const unavailable = coordinatorUnavailableReason();

        if (unavailable) {
            ctx.skipSuiteTests = unavailable;

            return;
        }

        encounter = (await postEncounter(uniqueHn('ACT'), { clinic: 'med' })).body.id;
        coordinatorWithStages(coordinator.id, role, [ 'waiting', 'done' ], []);
        screen = await joinMuc({ name: 'p1', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        await screen.driver.url(screenUrl());
        await (await find('#signin-token')).setValue(generateToken({
            displayName: coordinator.name,
            userClaims: { hospital_role: 'coordinator', id: coordinator.id }
        }).jwt);
        await (await find('#signin-submit')).click();
        await (await find('#board')).waitForDisplayed({ timeout: 10_000 });
    });

    it('wears "view only" on a lane the role views but does not act on', async () => {
        await (await find(`#queue-waiting .queue-entry[data-encounter="${encounter}"]`)).waitForDisplayed({ timeout: 15_000 });
        expect(await (await find('#queue-waiting .lane-acting')).getText()).toBe('ดูอย่างเดียว');
    });

    it('keeps the card\'s send-on button in place, greyed and locked', async () => {
        const go = await find(`.ticket:has(.queue-entry[data-encounter="${encounter}"]) .card-go`);

        expect(await go.isDisplayed()).toBe(true);
        expect(await go.getAttribute('class')).toContain('locked');
        expect(await go.getAttribute('aria-disabled')).toBe('true');
    });

    it('says the role\'s name and what it lacks when the locked button is pressed, and sends nothing', async () => {
        await (await find(`.ticket:has(.queue-entry[data-encounter="${encounter}"]) .card-go`)).click();
        await (await find('#notice')).waitForDisplayed({ timeout: 5_000 });

        const notice = await (await find('#notice-text')).getText();

        expect(notice).toContain(role);
        expect(notice).toContain('ไม่มีสิทธิ์');
        expect((await getEncounter(encounter)).body.stage).toBe('waiting');
    });

    it('shows a lock alert at the top of the panel, with its controls locked', async () => {
        await (await find(`.queue-entry[data-encounter="${encounter}"] .card-open`)).click();
        await (await find('.sheet .sheet-alert[data-kind="locked"]')).waitForDisplayed({ timeout: 5_000 });
        expect(await (await find('.sheet .stage-go')).getAttribute('class')).toContain('locked');
        expect(await (await find('.sheet .stage-done')).getAttribute('class')).toContain('locked');
    });

    it('refuses the same request made directly with 403 not_acting', async () => {
        const token = await screen.driver.execute(() => window.sessionStorage.getItem('coordinator-token') ?? '');
        const response = await callCoordinator(`/screen/api/encounters/${encounter}/stage`,
            { body: JSON.stringify({ stage: 'registration' }), method: 'POST' }, token);

        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: 'not_acting', role, stage: 'waiting' });
    });
});
