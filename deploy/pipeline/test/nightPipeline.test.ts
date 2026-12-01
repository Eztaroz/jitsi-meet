import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const ci = readFileSync(new URL('../../../.gitlab-ci.yml', import.meta.url), 'utf8').replace(/\r\n/gu, '\n');

/**
 * The text of a top-level job of the pipeline file.
 *
 * @param {string} name - The job.
 * @returns {string}
 */
function job(name: string): string {
    const match = new RegExp(`^${name}:\n((?: .*\n|\n)*)`, 'mu').exec(ci);

    assert.ok(match, `the job ${name} exists`);

    return match[1];
}

describe('the night pipeline (ADR 0017)', () => {
    it('deploys the workers, allowing the only recorder bot, in a stage after the rollback', () => {
        const night = job('deploy-workers-night');
        const stages = ci.slice(ci.indexOf('stages:'), ci.indexOf('\n\n', ci.indexOf('stages:'))).split('\n').map(l => l.replace(/^\s*-\s*/u, ''));

        assert.match(night, /ALLOW_SINGLE_RECORDER_BOT: "1"/u);
        assert.match(night, /deployWorkersMain\.ts/u);
        assert.match(night, /- triggers/u);
        assert.ok(stages.indexOf('workers') > stages.indexOf('rollback'), 'a failing worker does not roll the central services back');
        assert.match(night, /stage: workers/u);
    });

    it('redeploys each central stack in an image that has curl, for the webhook and the checks', () => {
        const anchor = /^\.redeploy: &redeploy\n((?: .*\n)*)/mu.exec(ci);

        assert.ok(anchor, 'the redeploy jobs share one image');
        assert.match(anchor[1], /image: node:\d+-bookworm\n/u, 'the full Debian image: the slim one has no curl');
        for (const name of [ 'deploy-stack', 'deploy-stack-now', 'central-verify', 'central-rollback-redeploy' ]) {
            assert.match(job(name), /\*redeploy\b/u, `${name} runs in that image`);
            assert.match(job(name), /redeploy-central\.sh/u);
        }
    });

    it('checks that production runs this commit\'s build, and not on a rollback, which runs the previous one (ADR 0025)', () => {
        assert.match(job('central-verify'), /EXPECT_BUILD=\$\(echo "\$CI_COMMIT_SHA" \| cut -c1-8\)/u);
        assert.ok(!job('central-rollback-redeploy').includes('EXPECT_BUILD'));
    });

    it('is the only job that sets ALLOW_SINGLE_RECORDER_BOT, and the by-push job does not', () => {
        assert.equal(ci.match(/ALLOW_SINGLE_RECORDER_BOT: "1"/gu)?.length, 1);
        assert.ok(!job('deploy-workers').includes('ALLOW_SINGLE_RECORDER_BOT'));
    });
});
