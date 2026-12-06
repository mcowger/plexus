import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { parse } from 'yaml';

const workflow = parse(
  readFileSync(new URL('../../../../.github/workflows/ocr-review.yml', import.meta.url), 'utf8')
);
const steps = workflow.jobs['ocr-review'].steps;
const gate = steps.find((step: { id?: string }) => step.id === 'review-gate');
const marker = '<!-- ocr-review-detail -->';

describe('OCR review workflow', () => {
  let comments: { id?: number; user: { login: string }; body: string }[];
  let liveLabels: { name: string }[];
  let github: {
    paginate: ReturnType<typeof mock>;
    rest: {
      issues: {
        listComments: ReturnType<typeof mock>;
        createComment: ReturnType<typeof mock>;
        updateComment: ReturnType<typeof mock>;
      };
      pulls: {
        get: ReturnType<typeof mock>;
      };
    };
  };

  beforeEach(() => {
    comments = [];
    liveLabels = [];
    github = {
      paginate: mock(async () => comments),
      rest: {
        issues: {
          listComments: mock(),
          createComment: mock(async ({ body }: { body: string }) => {
            comments.push({
              id: comments.length + 1,
              user: { login: 'github-actions[bot]' },
              body,
            });
          }),
          updateComment: mock(),
        },
        pulls: {
          get: mock(async () => ({ data: { labels: liveLabels } })),
        },
      },
    };
  });

  async function runGate(
    eventName = 'pull_request_target',
    action = 'opened',
    options: {
      submitter?: string;
      payloadLabels?: { name: string }[];
      liveLabels?: { name: string }[];
    } = {}
  ) {
    if (options.liveLabels) {
      liveLabels = options.liveLabels;
    }
    const core = { info: mock(), setOutput: mock() };
    await runInNewContext(`(async () => { ${gate.with.script} })()`, {
      github,
      core,
      context: {
        eventName,
        repo: { owner: 'owner', repo: 'plexus' },
        payload: {
          action,
          pull_request: {
            number: 123,
            ...(options.submitter ? { user: { login: options.submitter } } : {}),
            labels: options.payloadLabels ?? [],
          },
        },
      },
    });
    return core;
  }

  it('does not trigger automatic reviews on pushes', () => {
    expect(workflow.on.pull_request_target.types).toEqual([
      'opened',
      'reopened',
      'ready_for_review',
    ]);
    expect(workflow.on.issue_comment.types).toEqual(['created']);
  });

  it('only lets explicit reruns cancel an active review', () => {
    expect(workflow.concurrency['cancel-in-progress']).toBe(
      "${{ github.event_name == 'issue_comment' }}"
    );
  });

  it('claims the first automatic review before allowing OCR to start', async () => {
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
    expect(core.setOutput).toHaveBeenCalledWith('should_run', 'true');
  });

  it.each(['opened', 'reopened', 'ready_for_review'])(
    'skips an automatic %s event when a review already exists',
    async (action) => {
      comments.push({ user: { login: 'github-actions[bot]' }, body: `${marker}\nPrior review` });

      const core = await runGate('pull_request_target', action);

      expect(core.setOutput).toHaveBeenCalledWith('should_run', 'false');
      expect(github.rest.issues.createComment).not.toHaveBeenCalled();
    }
  );

  it('does not retry an automatic attempt that only wrote its starting marker', async () => {
    await runGate();
    const core = await runGate('pull_request_target', 'ready_for_review');

    expect(core.setOutput).toHaveBeenCalledWith('should_run', 'false');
    expect(github.rest.issues.createComment).toHaveBeenCalledTimes(1);
  });

  it('ignores markers posted by anyone except the Actions bot', async () => {
    comments.push({ user: { login: 'contributor' }, body: marker });

    const core = await runGate();

    expect(core.setOutput).toHaveBeenCalledWith('should_run', 'true');
    expect(github.rest.issues.createComment).toHaveBeenCalledTimes(1);
  });

  it('allows explicit reruns without checking the automatic marker', async () => {
    comments.push({ user: { login: 'github-actions[bot]' }, body: marker });

    const core = await runGate('issue_comment');

    expect(core.setOutput).toHaveBeenCalledWith('should_run', 'true');
    expect(github.paginate).not.toHaveBeenCalled();
    expect(github.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('fails closed if the automatic attempt cannot be recorded', async () => {
    github.rest.issues.createComment.mockRejectedValue(new Error('GitHub API unavailable'));

    await expect(runGate()).rejects.toThrow('GitHub API unavailable');
  });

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
    expect(core.setOutput).toHaveBeenCalledWith('should_run', 'false');
    expect(github.paginate).not.toHaveBeenCalled();
    expect(github.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('honors skip-code-review from live PR labels even when webhook payload labels are empty', async () => {
    const core = await runGate('pull_request_target', 'opened', {
      submitter: 'mcowger',
      payloadLabels: [],
      liveLabels: [{ name: 'skip-code-review' }],
    });

    expect(github.rest.pulls.get).toHaveBeenCalledTimes(1);
    expect(core.setOutput).toHaveBeenCalledWith('should_run', 'false');
    expect(github.paginate).not.toHaveBeenCalled();
    expect(github.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('runs automatic review for mcowger when skip-code-review is absent from live labels even if payload labels are stale', async () => {
    const core = await runGate('pull_request_target', 'reopened', {
      submitter: 'mcowger',
      payloadLabels: [{ name: 'skip-code-review' }],
      liveLabels: [],
    });

    expect(github.rest.pulls.get).toHaveBeenCalledTimes(1);
    expect(core.setOutput).toHaveBeenCalledWith('should_run', 'true');
    expect(github.paginate).toHaveBeenCalledTimes(1);
    expect(github.rest.issues.createComment).toHaveBeenCalledTimes(1);
  });

  it('does not skip when skip-code-review is present on a PR submitted by someone else', async () => {
    const core = await runGate('pull_request_target', 'opened', {
      submitter: 'contributor',
      payloadLabels: [{ name: 'skip-code-review' }],
      liveLabels: [{ name: 'skip-code-review' }],
    });

    expect(github.rest.pulls.get).not.toHaveBeenCalled();
    expect(core.setOutput).toHaveBeenCalledWith('should_run', 'true');
    expect(github.paginate).toHaveBeenCalledTimes(1);
    expect(github.rest.issues.createComment).toHaveBeenCalledTimes(1);
  });

  it('matches submitter and skip-code-review label case-insensitively', async () => {
    const core = await runGate('pull_request_target', 'opened', {
      submitter: 'MCowger',
      liveLabels: [{ name: 'Skip-Code-Review' }],
    });

    expect(github.rest.pulls.get).toHaveBeenCalledTimes(1);
    expect(core.setOutput).toHaveBeenCalledWith('should_run', 'false');
    expect(github.paginate).not.toHaveBeenCalled();
    expect(github.rest.issues.createComment).not.toHaveBeenCalled();
  });

  it('still runs explicit issue_comment reruns when skip-code-review is present on a mcowger PR', async () => {
    const core = await runGate('issue_comment', 'created', {
      submitter: 'mcowger',
      payloadLabels: [{ name: 'skip-code-review' }],
      liveLabels: [{ name: 'skip-code-review' }],
    });

    expect(core.setOutput).toHaveBeenCalledWith('should_run', 'true');
    expect(github.rest.pulls.get).not.toHaveBeenCalled();
    expect(github.paginate).not.toHaveBeenCalled();
    expect(github.rest.issues.createComment).not.toHaveBeenCalled();
  });

  async function runVerdict(result: unknown, outcome = 'success') {
    await runGate();
    const verdict = steps.find((step: { name: string }) => step.name === 'Report OCR verdict');
    const core = { warning: mock(), error: mock(), setFailed: mock() };
    const readReview = mock(() => {
      if (result === undefined) throw new Error('ENOENT');
      return JSON.stringify(result);
    });

    await runInNewContext(`(async () => { ${verdict.with.script} })()`, {
      github,
      core,
      context: {
        serverUrl: 'https://github.com',
        runId: 1,
        repo: { owner: 'owner', repo: 'plexus' },
        payload: { pull_request: { number: 123 } },
      },
      require: () => ({
        readdirSync: () => [{ name: 'ocr-review.abc123', isDirectory: () => true }],
        existsSync: () => true,
        statSync: () => ({ mtimeMs: 1 }),
        readFileSync: readReview,
      }),
      process: { env: { REPORT_ROOT: '/runner/temp', OCR_OUTCOME: outcome } },
    });
    return core;
  }

  function lastBody() {
    const update = github.rest.issues.updateComment.mock.calls.at(-1)?.[0] as { body: string };
    return update.body;
  }

  it('updates the starting comment with the verdict instead of duplicating the marker', async () => {
    const core = await runVerdict({ comments: [], summary: { files_reviewed: 1 } });

    expect(github.rest.issues.updateComment).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'plexus',
      comment_id: 1,
      body: expect.stringContaining(marker),
    });
    expect(github.rest.issues.createComment).toHaveBeenCalledTimes(1);
    expect(lastBody()).toContain('Passing');
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it('fails on critical/high findings and ignores lows', async () => {
    const core = await runVerdict({
      comments: [
        { severity: 'high', path: 'a.ts', start_line: 3, end_line: 3, content: 'bad' },
        { severity: 'low', path: 'b.ts', content: 'nit' },
      ],
    });

    expect(lastBody()).toContain('Blocked');
    expect(core.setFailed).toHaveBeenCalledTimes(1);

    const lowOnly = await runVerdict({ comments: [{ severity: 'low', path: 'b.ts' }] });
    expect(lastBody()).toContain('Passing');
    expect(lowOnly.setFailed).not.toHaveBeenCalled();
  });

  it('never reports Passing when OCR did not finish cleanly', async () => {
    const partial = await runVerdict({ comments: [] }, 'failure');
    expect(lastBody()).toContain('Review incomplete');
    expect(lastBody()).not.toContain('Passing');
    expect(partial.setFailed).toHaveBeenCalledTimes(1);

    const unreadable = await runVerdict(undefined);
    expect(lastBody()).toContain('Review incomplete');
    expect(unreadable.setFailed).toHaveBeenCalledTimes(1);
  });

  it('gates every subsequent step, including the always-run verdict', () => {
    expect(gate).toBe(steps[0]);
    for (const step of steps.slice(1)) {
      expect(step.if).toContain("steps.review-gate.outputs.should_run == 'true'");
    }
    const verdict = steps.find((step: { name: string }) => step.name === 'Report OCR verdict');
    expect(verdict.if).toContain('always()');
  });
});
