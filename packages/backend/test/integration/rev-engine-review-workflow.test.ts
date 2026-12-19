import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { parse } from 'yaml';

const workflow = parse(
  readFileSync(
    new URL('../../../../.github/workflows/rev-engine-review.yml', import.meta.url),
    'utf8'
  )
);
const steps = workflow.jobs.review.steps;
const gate = steps.find((step: { id?: string }) => step.id === 'review-gate');
const verdictStep = steps.find(
  (step: { name?: string }) => step.name === 'Report RevEngine verdict'
);
const marker = '<!-- rev-engine-auto-review -->';
const headSha = 'a'.repeat(40);
const oldSha = 'b'.repeat(40);

type Review = {
  id: number;
  user: { login: string };
  body: string;
  commit_id: string;
};

function decisionBody({
  advice = 'fix, then merge',
  mode = 'human',
  fits = true,
  head = oldSha,
  pr = 123,
  repo = 'owner/plexus',
}: {
  advice?: string;
  mode?: string;
  fits?: boolean;
  head?: string;
  pr?: number;
  repo?: string;
} = {}) {
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      repo,
      pr,
      head,
      mode,
      advice,
      fits,
      base: mode === 'recheck' ? 'c'.repeat(40) : null,
    })
  ).toString('base64');
  return `### Automated review\n\n<!-- rev-engine -->\n\n<!-- rev-engine-decision:${payload} -->`;
}

function engineReview(overrides: Partial<Review> = {}): Review {
  return {
    id: 10,
    user: { login: 'github-actions[bot]' },
    body: decisionBody(),
    commit_id: oldSha,
    ...overrides,
  };
}

describe('RevEngine review workflow', () => {
  let comments: { id?: number; user: { login: string }; body: string }[];
  let reviews: Review[];
  let liveLabels: { name: string }[];
  let github: {
    paginate: ReturnType<typeof mock>;
    rest: {
      issues: {
        listComments: ReturnType<typeof mock>;
        createComment: ReturnType<typeof mock>;
        updateComment: ReturnType<typeof mock>;
        deleteComment: ReturnType<typeof mock>;
      };
      pulls: {
        get: ReturnType<typeof mock>;
        listReviews: ReturnType<typeof mock>;
      };
    };
  };

  beforeEach(() => {
    comments = [];
    reviews = [];
    liveLabels = [];
    github = {
      paginate: mock(async (fn: unknown) => {
        if (fn === github.rest.pulls.listReviews) return reviews;
        return comments;
      }),
      rest: {
        issues: {
          listComments: mock(),
          createComment: mock(async ({ body }: { body: string }) => {
            const comment = {
              id: comments.length + 1,
              user: { login: 'github-actions[bot]' },
              body,
            };
            comments.push(comment);
            return { data: comment };
          }),
          updateComment: mock(
            async ({ comment_id, body }: { comment_id: number; body: string }) => {
              const comment = comments.find((c) => c.id === comment_id);
              if (comment) comment.body = body;
            }
          ),
          deleteComment: mock(async ({ comment_id }: { comment_id: number }) => {
            const index = comments.findIndex((c) => c.id === comment_id);
            if (index !== -1) comments.splice(index, 1);
          }),
        },
        pulls: {
          get: mock(async () => ({ data: { labels: liveLabels } })),
          listReviews: mock(),
        },
      },
    };
  });

  async function runGate(
    eventName = 'pull_request_target',
    action = 'opened',
    options: {
      submitter?: string;
      submitterType?: string;
      payloadLabels?: { name: string }[];
      liveLabels?: { name: string }[];
      inputs?: Record<string, string>;
    } = {}
  ) {
    if (options.liveLabels) {
      liveLabels = options.liveLabels;
    }
    const core = { info: mock(), warning: mock(), setOutput: mock(), setFailed: mock() };
    await runInNewContext(`(async () => { ${gate.with.script} })()`, {
      github,
      core,
      Buffer,
      context: {
        eventName,
        repo: { owner: 'owner', repo: 'plexus' },
        payload: {
          action,
          issue: { number: 123 },
          inputs: options.inputs ?? {},
          pull_request: {
            number: 123,
            user: {
              login: options.submitter ?? 'contributor',
              type: options.submitterType ?? 'User',
            },
            labels: options.payloadLabels ?? [],
            head: { sha: headSha },
          },
        },
      },
    });
    return core;
  }

  function outputs(core: { setOutput: ReturnType<typeof mock> }) {
    return Object.fromEntries(core.setOutput.mock.calls.map(([k, v]) => [k, v]));
  }

  it('triggers on the expected events only', () => {
    expect(workflow.on.pull_request_target.types).toEqual([
      'opened',
      'reopened',
      'ready_for_review',
      'synchronize',
    ]);
    expect(workflow.on.issue_comment.types).toEqual(['created']);
    expect(workflow.on.workflow_dispatch.inputs['pr-number'].required).toBe(true);
    expect(workflow.on.workflow_dispatch.inputs.mode.options).toEqual([
      'human',
      'agent',
      'recheck',
    ]);
  });

  it('only lets explicit reruns cancel an active review', () => {
    expect(workflow.concurrency['cancel-in-progress']).toBe(
      "${{ github.event_name == 'issue_comment' }}"
    );
  });

  it('runs on an issue_comment without claiming or checking anything else', async () => {
    comments.push({ user: { login: 'github-actions[bot]' }, body: marker });
    reviews.push(engineReview({ id: 7 }), engineReview({ id: 9 }));

    const core = await runGate('issue_comment', 'created');

    expect(outputs(core)).toMatchObject({
      should_run: 'true',
      mode: '',
      pr_number: 123,
      last_review_id: 9,
    });
    expect(github.paginate).toHaveBeenCalledWith(github.rest.pulls.listReviews, {
      owner: 'owner',
      repo: 'plexus',
      pull_number: 123,
      per_page: 100,
    });
    expect(github.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('passes the workflow_dispatch mode through', async () => {
    const core = await runGate('workflow_dispatch', undefined, {
      inputs: { 'pr-number': '77', mode: 'recheck' },
    });

    expect(outputs(core)).toMatchObject({
      should_run: 'true',
      mode: 'recheck',
      pr_number: 77,
      last_review_id: 0,
    });
  });

  it('claims the first automatic review and runs a human review', async () => {
    const core = await runGate();

    expect(github.paginate).toHaveBeenCalledWith(github.rest.issues.listComments, {
      owner: 'owner',
      repo: 'plexus',
      issue_number: 123,
      per_page: 100,
    });
    expect(github.rest.issues.createComment).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'plexus',
      issue_number: 123,
      body: expect.stringContaining(marker),
    });
    expect(github.rest.issues.createComment).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'plexus',
      issue_number: 123,
      body: expect.stringContaining('`/review`'),
    });
    expect(outputs(core)).toMatchObject({
      should_run: 'true',
      mode: 'human',
      claimed: 'true',
      claim_comment_id: 1,
      last_review_id: 0,
    });
  });

  it('outputs the highest existing engine review id as last_review_id', async () => {
    reviews.push(
      engineReview({ id: 4 }),
      engineReview({ id: 12 }),
      engineReview({ id: 12, user: { login: 'contributor' } })
    );

    const core = await runGate('workflow_dispatch', undefined, {
      inputs: { 'pr-number': '123', mode: 'human' },
    });

    expect(outputs(core).last_review_id).toBe(12);
  });

  it.each(['opened', 'reopened', 'ready_for_review'])(
    'skips an automatic %s event when an engine review already exists',
    async (action) => {
      reviews.push(engineReview({ id: 12 }));

      const core = await runGate('pull_request_target', action);

      expect(outputs(core).should_run).toBe('false');
      expect(github.rest.issues.createComment).not.toHaveBeenCalled();
    }
  );

  it.each(['opened', 'reopened', 'ready_for_review'])(
    'skips an automatic %s event when a review was already claimed',
    async (action) => {
      comments.push({ user: { login: 'github-actions[bot]' }, body: `${marker}\nStarted` });

      const core = await runGate('pull_request_target', action);

      expect(outputs(core).should_run).toBe('false');
      expect(github.rest.issues.createComment).not.toHaveBeenCalled();
    }
  );

  it('skips automatic review without claiming when skip-code-review is present and submitter is mcowger', async () => {
    const core = await runGate('pull_request_target', 'opened', {
      submitter: 'mcowger',
      payloadLabels: [{ name: 'skip-code-review' }],
      liveLabels: [{ name: 'skip-code-review' }],
    });

    expect(github.rest.pulls.get).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'plexus',
      pull_number: 123,
    });
    expect(outputs(core).should_run).toBe('false');
    expect(github.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('lets the skip-code-review label skip an automatic recheck on synchronize too', async () => {
    reviews.push(engineReview());

    const core = await runGate('pull_request_target', 'synchronize', {
      submitter: 'mcowger',
      liveLabels: [{ name: 'skip-code-review' }],
    });

    expect(outputs(core).should_run).toBe('false');
    expect(github.rest.pulls.listReviews).not.toHaveBeenCalled();
  });

  it('ignores a skip-code-review label on a PR submitted by someone else', async () => {
    const core = await runGate('pull_request_target', 'opened', {
      submitter: 'contributor',
      payloadLabels: [{ name: 'skip-code-review' }],
      liveLabels: [{ name: 'skip-code-review' }],
    });

    expect(github.rest.pulls.get).not.toHaveBeenCalled();
    expect(outputs(core).should_run).toBe('true');
    expect(github.rest.issues.createComment).toHaveBeenCalledTimes(1);
  });

  it('skips a PR opened by a bot', async () => {
    const core = await runGate('pull_request_target', 'opened', {
      submitter: 'dependabot[bot]',
      submitterType: 'Bot',
    });

    expect(outputs(core).should_run).toBe('false');
    expect(github.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('claims and runs an automatic review for a fork author without write access', async () => {
    const core = await runGate('pull_request_target', 'opened', {
      submitter: 'outside-contributor',
    });

    expect(github.rest.pulls.get).not.toHaveBeenCalled();
    expect(github.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(outputs(core)).toMatchObject({ should_run: 'true', mode: 'human' });
  });

  it('schedules a recheck on synchronize for a fork author without write access', async () => {
    reviews.push(engineReview({ body: decisionBody({ advice: 'fix, then merge' }) }));

    const core = await runGate('pull_request_target', 'synchronize', {
      submitter: 'outside-contributor',
    });

    expect(outputs(core)).toMatchObject({
      should_run: 'true',
      mode: 'recheck',
      last_review_id: 10,
    });
  });

  it('runs the vendored action checked out from the trusted ref', () => {
    const rev = steps.find((step: { id?: string }) => step.id === 'rev');
    const checkoutIdx = steps.findIndex(
      (step: { uses?: string }) => step.uses === 'actions/checkout@v7'
    );
    expect(checkoutIdx).toBeGreaterThan(-1);
    expect(steps[checkoutIdx].with['persist-credentials']).toBe(false);
    expect(steps[checkoutIdx].with).not.toHaveProperty('ref');
    expect(checkoutIdx).toBeLessThan(steps.indexOf(rev));
    expect(rev.uses).toBe('./.github/actions/rev-engine');
    expect(rev.with['trust-pull-request-events']).toBe('true');
  });

  describe('synchronize', () => {
    const sync = () => runGate('pull_request_target', 'synchronize');

    it('skips when there are no reviews', async () => {
      const core = await sync();

      expect(outputs(core).should_run).toBe('false');
      expect(github.rest.issues.createComment).not.toHaveBeenCalled();
    });

    it.each(['fix, then merge', 'merge and fast-follow'])(
      'rechecks when the latest full review advises "%s" on an older commit',
      async (advice) => {
        reviews.push(engineReview({ body: decisionBody({ advice }) }));

        const core = await sync();

        expect(outputs(core)).toMatchObject({
          should_run: 'true',
          mode: 'recheck',
          last_review_id: 10,
        });
        expect(github.rest.issues.createComment).not.toHaveBeenCalled();
      }
    );

    it.each(['ship it', 'merge'])('skips when the advice is "%s"', async (advice) => {
      reviews.push(engineReview({ body: decisionBody({ advice }) }));

      const core = await sync();

      expect(outputs(core).should_run).toBe('false');
    });

    it('skips when the latest review says the change does not fit', async () => {
      reviews.push(engineReview({ body: decisionBody({ fits: false }) }));

      const core = await sync();

      expect(outputs(core).should_run).toBe('false');
    });

    it('skips when the latest review is itself a recheck', async () => {
      reviews.push(engineReview({ body: decisionBody({ mode: 'recheck' }) }));

      const core = await sync();

      expect(outputs(core).should_run).toBe('false');
    });

    it('skips when the latest review already covers the head commit', async () => {
      reviews.push(engineReview({ commit_id: headSha, body: decisionBody({ head: headSha }) }));

      const core = await sync();

      expect(outputs(core).should_run).toBe('false');
    });

    it('ignores reviews not posted by github-actions[bot]', async () => {
      reviews.push(engineReview({ user: { login: 'contributor' } }));

      const core = await sync();

      expect(outputs(core).should_run).toBe('false');
    });

    it('ignores reviews without the rev-engine marker', async () => {
      reviews.push(engineReview({ body: decisionBody().replace('<!-- rev-engine -->', 'plain') }));

      const core = await sync();

      expect(outputs(core).should_run).toBe('false');
    });

    it.each([
      ['a footer naming a different PR', decisionBody({ pr: 999 })],
      ['a footer naming a different head', decisionBody({ head: 'd'.repeat(40) })],
      ['a malformed footer', '<!-- rev-engine -->\n\n<!-- rev-engine-decision:not-base64!!! -->'],
      [
        'a duplicated footer line',
        `<!-- rev-engine -->\n<!-- rev-engine-decision:AAA== -->\n${decisionBody()}`,
      ],
    ])('skips on %s', async (_label, body) => {
      reviews.push(engineReview({ body }));

      const core = await sync();

      expect(outputs(core).should_run).toBe('false');
    });

    it('uses the last engine review when several exist', async () => {
      reviews.push(
        engineReview({ body: decisionBody({ advice: 'not safe to merge' }) }),
        engineReview({ body: decisionBody({ advice: 'fix, then merge' }) })
      );

      const core = await sync();

      expect(outputs(core)).toMatchObject({ should_run: 'true', mode: 'recheck' });
    });
  });

  describe('verdict', () => {
    async function runVerdict(outcome = 'success', env: Record<string, string> = {}) {
      const core = { info: mock(), warning: mock(), setFailed: mock() };
      await runInNewContext(`(async () => { ${verdictStep.with.script} })()`, {
        github,
        core,
        Buffer,
        context: {
          serverUrl: 'https://github.com',
          runId: 42,
          repo: { owner: 'owner', repo: 'plexus' },
        },
        process: {
          env: {
            REV_OUTCOME: outcome,
            LAST_REVIEW_ID: '0',
            PR_NUMBER: '123',
            ...env,
          },
        },
      });
      return core;
    }

    it('fails when the action did not succeed', async () => {
      const core = await runVerdict('failure');

      expect(core.setFailed).toHaveBeenCalledWith(
        'RevEngine review did not complete; no verdict was produced.'
      );
      expect(github.paginate).not.toHaveBeenCalled();
    });

    it('rewrites the claim comment when the automatic review fails', async () => {
      comments.push({
        id: 5,
        user: { login: 'github-actions[bot]' },
        body: `${marker}\n## RevEngine\n\nThe one-time automatic review has started.`,
      });

      const core = await runVerdict('failure', { CLAIMED: 'true', CLAIM_COMMENT_ID: '5' });

      expect(github.rest.issues.updateComment).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'plexus',
        comment_id: 5,
        body: expect.stringContaining(marker),
      });
      const body = github.rest.issues.updateComment.mock.calls.at(-1)?.[0].body as string;
      expect(body).toContain('did not complete');
      expect(body).toContain('/review');
      expect(body).toContain('actions/runs/42');
      expect(body).not.toContain('has started');
      expect(core.setFailed).toHaveBeenCalledTimes(1);
    });

    it('does not touch comments when a comment-triggered review fails', async () => {
      comments.push({ id: 5, user: { login: 'github-actions[bot]' }, body: marker });

      const core = await runVerdict('failure');

      expect(github.rest.issues.updateComment).not.toHaveBeenCalled();
      expect(core.setFailed).toHaveBeenCalledTimes(1);
    });

    it('warns instead of failing when the claim comment update fails', async () => {
      github.rest.issues.updateComment.mockRejectedValue(new Error('boom'));

      const core = await runVerdict('failure', { CLAIMED: 'true', CLAIM_COMMENT_ID: '5' });

      expect(core.warning).toHaveBeenCalledTimes(1);
      expect(core.setFailed).toHaveBeenCalledTimes(1);
    });

    it('fails when the new review advises "not safe to merge"', async () => {
      reviews.push(engineReview({ id: 11, body: decisionBody({ advice: 'not safe to merge' }) }));

      const core = await runVerdict('success', { LAST_REVIEW_ID: '10' });

      expect(core.setFailed).toHaveBeenCalledWith('RevEngine advises: not safe to merge.');
    });

    it('passes on "fix, then merge"', async () => {
      reviews.push(engineReview({ id: 11 }));

      const core = await runVerdict('success', { LAST_REVIEW_ID: '10' });

      expect(core.setFailed).not.toHaveBeenCalled();
      expect(core.warning).not.toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('fix, then merge'));
    });

    it('ignores reviews with an id at or below last_review_id', async () => {
      reviews.push(
        engineReview({ id: 10 }),
        engineReview({ id: 11, body: decisionBody({ advice: 'ship it' }) })
      );

      const core = await runVerdict('success', { LAST_REVIEW_ID: '10' });

      expect(core.setFailed).not.toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('ship it'));
    });

    it('warns and passes when no new review appeared', async () => {
      reviews.push(engineReview({ id: 10 }));

      const core = await runVerdict('success', { LAST_REVIEW_ID: '10' });

      expect(core.warning).toHaveBeenCalledTimes(1);
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('picks the verdict of the highest new review id', async () => {
      reviews.push(
        engineReview({ id: 11, body: decisionBody({ advice: 'not safe to merge' }) }),
        engineReview({ id: 13, body: decisionBody({ advice: 'merge' }) }),
        engineReview({ id: 12, body: decisionBody({ advice: 'fix, then merge' }) })
      );

      const core = await runVerdict('success', { LAST_REVIEW_ID: '10' });

      expect(core.setFailed).not.toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('merge.'));
    });

    it('ignores new reviews not posted by github-actions[bot]', async () => {
      reviews.push(engineReview({ id: 11, user: { login: 'contributor' } }));

      const core = await runVerdict('success', { LAST_REVIEW_ID: '10' });

      expect(core.warning).toHaveBeenCalledTimes(1);
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('deletes the claim comment when a claimed run posts a review', async () => {
      comments.push({
        id: 5,
        user: { login: 'github-actions[bot]' },
        body: `${marker}\n## RevEngine\n\nThe one-time automatic review has started.`,
      });
      reviews.push(engineReview({ id: 11, body: decisionBody({ advice: 'merge' }) }));

      const core = await runVerdict('success', {
        LAST_REVIEW_ID: '10',
        CLAIMED: 'true',
        CLAIM_COMMENT_ID: '5',
      });

      expect(github.rest.issues.deleteComment).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'plexus',
        comment_id: 5,
      });
      expect(core.setFailed).not.toHaveBeenCalled();
      expect(core.warning).not.toHaveBeenCalled();
    });

    it('deletes the claim comment even when the posted review advises "not safe to merge"', async () => {
      comments.push({
        id: 5,
        user: { login: 'github-actions[bot]' },
        body: `${marker}\n## RevEngine\n\nThe one-time automatic review has started.`,
      });
      reviews.push(engineReview({ id: 11, body: decisionBody({ advice: 'not safe to merge' }) }));

      const core = await runVerdict('success', {
        LAST_REVIEW_ID: '10',
        CLAIMED: 'true',
        CLAIM_COMMENT_ID: '5',
      });

      expect(github.rest.issues.deleteComment).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'plexus',
        comment_id: 5,
      });
      expect(core.setFailed).toHaveBeenCalledWith('RevEngine advises: not safe to merge.');
    });

    it('keeps the claim comment when no new review appeared', async () => {
      comments.push({
        id: 5,
        user: { login: 'github-actions[bot]' },
        body: `${marker}\n## RevEngine\n\nThe one-time automatic review has started.`,
      });
      reviews.push(engineReview({ id: 10 }));

      const core = await runVerdict('success', {
        LAST_REVIEW_ID: '10',
        CLAIMED: 'true',
        CLAIM_COMMENT_ID: '5',
      });

      expect(github.rest.issues.deleteComment).not.toHaveBeenCalled();
      expect(core.warning).toHaveBeenCalledTimes(1);
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('does not delete comments when a non-claimed run posts a review', async () => {
      comments.push({ id: 5, user: { login: 'github-actions[bot]' }, body: marker });
      reviews.push(engineReview({ id: 11, body: decisionBody({ advice: 'merge' }) }));

      const core = await runVerdict('success', { LAST_REVIEW_ID: '10' });

      expect(github.rest.issues.deleteComment).not.toHaveBeenCalled();
      expect(core.setFailed).not.toHaveBeenCalled();
    });

    it('warns instead of failing when deleting the claim comment fails', async () => {
      github.rest.issues.deleteComment.mockRejectedValue(new Error('boom'));
      reviews.push(engineReview({ id: 11, body: decisionBody({ advice: 'merge' }) }));

      const core = await runVerdict('success', {
        LAST_REVIEW_ID: '10',
        CLAIMED: 'true',
        CLAIM_COMMENT_ID: '5',
      });

      expect(core.warning).toHaveBeenCalledTimes(1);
      expect(core.setFailed).not.toHaveBeenCalled();
    });
  });

  it('gates every step after the gate, including the always-run verdict', () => {
    expect(gate).toBe(steps[0]);
    for (const step of steps.slice(1)) {
      expect(step.if).toContain("steps.review-gate.outputs.should_run == 'true'");
    }
    expect(verdictStep.if).toContain('always()');
  });
});
