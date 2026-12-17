import { v4 as uuidv4 } from 'uuid';

import { Participant } from '../../helpers/Participant';
import { setTestProperties } from '../../helpers/TestProperties';
import {
    callCoordinator,
    coordinatorUnavailableReason,
    coordinatorWithStages,
    postEncounter,
    postStage,
    screenUrl
} from '../../helpers/coordinator';
import { joinMuc } from '../../helpers/joinMuc';
import { uniqueHn } from '../../helpers/recorderBot';
import { generateToken } from '../../helpers/token';

setTestProperties(__filename, {
    description: 'A coordinator whose role views only waiting and done sees the other stages of the board as narrow \
hatched lanes with a lock, their names and "นอกบทบาท", with no cards in them, while the lanes the role views keep their \
cards. An encounter of a stage beyond the role is nowhere on the page, and the service answers 404 unknown_encounter to \
the coordinator\'s token that asks for it. Needs the test deployment\'s clinic "med". Skipped unless the deployment is \
the JWT variant of the recorder bot\'s test deployment with the coordinator service on top of it.',
    usesBrowsers: [ 'p1' ]
});

describe('Coordinator: Viewing enforced', () => {
    const coordinator = { id: `coordinator-${uuidv4()}`, name: 'ผู้ประสานงาน จำกัดบทบาท' };
    let screen: Participant;
    let shown: string;
    let hidden: string;

    const find = (selector: string) => screen.driver.$(selector);

    it('setup', async () => {
        const unavailable = coordinatorUnavailableReason();

        if (unavailable) {
            ctx.skipSuiteTests = unavailable;

            return;
        }

        shown = (await postEncounter(uniqueHn('VIEW'), { clinic: 'med' })).body.id;
        hidden = (await postEncounter(uniqueHn('VIEW'), { clinic: 'med' })).body.id;
        expect((await postStage(hidden, 'examination')).status).toBe(200);
        coordinatorWithStages(coordinator.id, `Waiting only ${uuidv4()}`, [ 'waiting', 'done' ]);
        screen = await joinMuc({ name: 'p1', token: generateToken({ displayName: 'x' }) }, { roomName: `scratch-${uuidv4()}` });
        await screen.driver.url(screenUrl());
        await (await find('#signin-token')).setValue(generateToken({
            displayName: coordinator.name,
            userClaims: { hospital_role: 'coordinator', id: coordinator.id }
        }).jwt);
        await (await find('#signin-submit')).click();
        await (await find('#board')).waitForDisplayed({ timeout: 10_000 });
    });

    it('keeps the cards of a viewed stage in their lane', async () => {
        await (await find(`#queue-waiting .queue-entry[data-encounter="${shown}"]`)).waitForDisplayed({ timeout: 15_000 });
        expect(await (await find('#queue-waiting')).getAttribute('class')).not.toContain('outside');
        expect(await (await find('#queue-done')).getAttribute('class')).not.toContain('outside');
    });

    it('draws a stage beyond Viewing as a locked lane with no card in it', async () => {
        expect(await (await find('#queue-examination')).getAttribute('class')).toContain('outside');
        expect(await (await find('#queue-examination .outside-note')).isDisplayed()).toBe(true);
        expect(await (await find('#queue-examination .outside-note')).getText()).toContain('นอกบทบาท');
        expect((await screen.driver.$$('#queue-examination .queue-entry')).length).toBe(0);
    });

    it('does not carry the encounter beyond Viewing anywhere on the page', async () => {
        expect(await screen.driver.execute((id: string) => document.body.innerHTML.includes(id), hidden)).toBe(false);
    });

    it('answers 404 unknown_encounter for an encounter beyond Viewing', async () => {
        const token = await screen.driver.execute(() => window.sessionStorage.getItem('coordinator-token') ?? '');
        const response = await callCoordinator(`/screen/api/encounters/${hidden}/doctor`,
            { body: JSON.stringify({ doctor: 'x' }), method: 'POST' }, token);

        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: 'unknown_encounter' });
    });
});
