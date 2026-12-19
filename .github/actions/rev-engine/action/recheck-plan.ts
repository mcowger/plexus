// Decides whether a recheck can run, from the reviews already on the pull request and the git changes since the full
// review. It holds no token and no model key, and reads only files the action wrote.
//
//   node action/recheck-plan.ts select    prints the commit of the latest full review, or nothing
//   node action/recheck-plan.ts plan      writes the plan to PLAN_PATH, and a comment to COMMENT_PATH when it cannot run
//
// Env: REVIEWS_PATH (this action's reviews, as a JSON array of {id, commit_id, body}); for plan also HEAD,
// NUMSTAT_PATH (git diff --numstat --no-renames, full review commit to head), NUMSTAT_OK (false when git could not
// diff them), PLAN_PATH, COMMENT_PATH.
import { readFile, writeFile } from "node:fs/promises";
import { checkIncrement, latestFullReview, parseNumstat, readBaseReview, skippedComment, type PriorFinding, type ReviewRecord } from "./recheck.ts";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

const reviews = JSON.parse(await readFile(required("REVIEWS_PATH"), "utf8")) as ReviewRecord[];
const identity = { repo: required("GITHUB_REPOSITORY"), pr: Number(required("NUMBER")) };
const base = latestFullReview(reviews, identity);

if (process.argv[2] === "select") {
  if (base) console.log(base.commit_id);
  process.exit(0);
}

const head = required("HEAD");
const planPath = required("PLAN_PATH");

async function skip(reason: string): Promise<never> {
  await writeFile(planPath, `${JSON.stringify({ ok: false, reason })}\n`);
  await writeFile(required("COMMENT_PATH"), skippedComment(reason, base?.commit_id));
  console.error(`recheck skipped: ${reason}`);
  process.exit(0);
}

const review = readBaseReview(base, identity);
if (!review.ok) await skip(review.reason);
else if (review.commit === head) await skip("There are no new commits since the full review.");
else if (process.env.NUMSTAT_OK?.trim() === "false") {
  await skip("The full review's commit is no longer in this branch's history, as after a force push, so the new commits cannot be told apart from the reviewed ones.");
} else {
  const files = parseNumstat(await readFile(required("NUMSTAT_PATH"), "utf8"));
  const increment = checkIncrement(files, review.kind, [...review.findings.map((finding) => finding.file), ...review.adviceFiles]);
  if (!increment.ok) await skip(increment.reason);
  else {
    const prior: PriorFinding[] = review.findings.map((finding, index) => ({ ...finding, id: `F${index + 1}` }));
    await writeFile(planPath, `${JSON.stringify({ ok: true, kind: review.kind, gate: review.gate, base: review.commit, head, lines: increment.lines, outside: increment.outside, prior })}\n`);
    console.error(`recheck planned: ${prior.length} earlier finding(s), ${increment.lines} changed line(s) outside tests`);
  }
}
