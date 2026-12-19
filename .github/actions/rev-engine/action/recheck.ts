// The rules of a recheck: a review of only the commits pushed since a full review, which can stand in for a new full
// review when the commits fix what that review found. Nothing here calls a model or the network; the pieces that do
// are action/recheck-plan.ts (reads reviews and the git diff) and action/post.ts (posts the result).
//
// A recheck exists so that a pull request whose review said "merge and fast-follow" or "fix, then merge" can be cleared
// after the fix, without a full re-review that could find new things forever. So it is bounded three ways:
//   - it starts only from a full review, never from a recheck, so at most one runs per full review;
//   - it refuses a fix that is too big to be a fix, and does not clear when it changes files the findings were not
//     about unless a fix for a finding needed them (the model says which, and the review shows it);
//   - it clears only when every earlier finding is fixed and the new commits add little and nothing above low severity.
//     After a blockers-only review, the earlier findings are only those that held the merge, the new commits keep it
//     from clearing only with a high severity finding, and a change in an advice finding's file is not outside.
import { hasMarker, MARKER, type Finding, type Severity } from "./comments.ts";
import { formatRecommendation, readDecision, type Recommendation, type ReviewIdentity } from "./review-decision.ts";

/** A recheck names the full review it follows on a line of its own, so Auto-merge can tell it from a full review. */
const RECHECK_LINE = /^<!-- rev-engine-recheck base=([0-9a-f]{40}) -->[ \t]*$/m;

export function recheckMarker(baseSha: string): string {
  return `<!-- rev-engine-recheck base=${baseSha} -->`;
}

/** The full review's commit that a recheck names, or null when the body is not a recheck. */
export function recheckBase(body: string): string | null {
  return body.match(RECHECK_LINE)?.[1] ?? null;
}

/** What the full review recommended, which sets how large a fix may be. */
export type BaseKind = "fast-follow" | "fix-then-merge";

/** The most changed lines, outside test files, that the commits since a full review may have. */
export const LINE_CAPS: Record<BaseKind, number> = { "fast-follow": 150, "fix-then-merge": 400 };
/** A recheck clears with at most this many new findings, all low severity. A blockers-only recheck has no such limit. */
export const MAX_NEW_FINDINGS = 2;

export interface ReviewRecord {
  id: number;
  commit_id: string;
  body: string;
}

/** Keep an invalid or legacy latest review so it cannot silently fall back to an older full review. */
export function latestFullReview(reviews: ReviewRecord[], identity: ReviewIdentity): ReviewRecord | null {
  return reviews.filter((review) => hasMarker(review.body) && readDecision(review.body, identity, review.commit_id)?.mode !== "recheck").at(-1) ?? null;
}

/**
 * Which earlier findings a recheck holds the merge for. "all": every finding the full review recorded. "blockers": the
 * full review recorded only the findings its merge verdict said must be fixed first, because it ran with blockers-only.
 */
export type Gate = "all" | "blockers";

export type BaseReview =
  | { ok: true; kind: BaseKind; commit: string; findings: Finding[]; gate: Gate; adviceFiles: string[] }
  | { ok: false; reason: string };

/** Whether a full review can be rechecked, and what it found. */
export function readBaseReview(review: ReviewRecord | null, identity: ReviewIdentity): BaseReview {
  if (!review) return { ok: false, reason: "RevEngine has not posted a full review of this pull request yet." };
  const decision = readDecision(review.body, identity, review.commit_id);
  if (!decision || decision.mode !== "human") return { ok: false, reason: "The latest full review has no valid decision record. Run a fresh full review." };
  const kind: BaseKind | null = decision.advice === "merge and fast-follow" ? "fast-follow"
    : decision.advice === "fix, then merge" ? "fix-then-merge" : null;
  if (!kind) {
    return { ok: false, reason: "The latest full review did not recommend \"merge and fast-follow\" or \"fix, then merge\", so there is nothing for a recheck to clear." };
  }
  if (!decision.fits) {
    return { ok: false, reason: "The latest full review's fit check did not say the change fits the project, and a recheck does not judge fit again." };
  }
  const encoded = decision.findings;
  if (!encoded) return { ok: false, reason: "The latest full review does not list its findings in a form a recheck can read, as reviews from before rechecks existed do not." };
  if (encoded.truncated) return { ok: false, reason: "The latest full review had too many findings for a recheck to be sure it checks them all." };
  return { ok: true, kind, commit: review.commit_id, findings: encoded.findings, gate: decision.gate === "blockers" ? "blockers" : "all", adviceFiles: decision.advice_files ?? [] };
}

export interface ChangedFile {
  path: string;
  added: number;
  deleted: number;
}

/** Reads `git diff --numstat --no-renames`. A binary file shows "-" for both counts. */
export function parseNumstat(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (match) files.push({ path: match[3]!, added: match[1] === "-" ? 0 : Number(match[1]), deleted: match[2] === "-" ? 0 : Number(match[2]) });
  }
  return files;
}

/** Test files, which fixes often grow far past the code they test, so they count toward neither limit. */
export function isTestFile(path: string): boolean {
  return /(^|\/)(tests?|__tests__|specs?|e2e)\//i.test(path)
    || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(path)
    || /\.test\.sql$/i.test(path)
    || /(^|\/)test_[^/]*\.py$|_test\.(py|go|rb)$/i.test(path);
}

/** More changed files outside the findings' files than this is new work, whatever the model says about them. */
export const MAX_OUTSIDE_FILES = 10;

export type Increment = { ok: true; lines: number; outside: string[] } | { ok: false; reason: string };

/**
 * Whether the commits since the full review are small enough to be a fix. A fix often has to touch more than the
 * findings' own files (a helper the finding asks for, its callers, a test, a document), so files outside them don't
 * fail it. They are listed for the model to judge, and a change it does not tie to a finding keeps the recheck from
 * clearing. Test files count toward neither limit and are never outside.
 */
export function checkIncrement(files: ChangedFile[], kind: BaseKind, findingFiles: string[]): Increment {
  if (!files.length) return { ok: false, reason: "There are no new changes since the full review." };
  const named = new Set(findingFiles);
  const outside = files.filter((file) => !isTestFile(file.path) && !named.has(file.path)).map((file) => file.path);
  if (outside.length > MAX_OUTSIDE_FILES) {
    return { ok: false, reason: `The new commits change ${outside.length} files the earlier findings were not about, more than the ${MAX_OUTSIDE_FILES} a recheck takes, so they are more than a fix.` };
  }
  const lines = files.filter((file) => !isTestFile(file.path)).reduce((sum, file) => sum + file.added + file.deleted, 0);
  const cap = LINE_CAPS[kind];
  if (lines > cap) {
    return { ok: false, reason: `The new commits change ${lines} lines outside tests, more than the ${cap} a recheck takes after a "${kind === "fast-follow" ? "merge and fast-follow" : "fix, then merge"}" review, so they are more than a fix.` };
  }
  return { ok: true, lines, outside };
}

export type FixState = "fixed" | "partly_fixed" | "open";

/** One earlier finding, as the plan hands it to the checker. */
export interface PriorFinding extends Finding {
  /** F1, F2 and so on. */
  id: string;
}

export interface FixCheck {
  id: string;
  state: FixState;
  reason: string;
}

/** The model's answer for one file outside the findings' files: whether a fix for a finding needed that change. */
export interface ScopeCheck {
  file: string;
  related: boolean;
  /** The finding (F1, F2 and so on) the change is for, when related. */
  finding: string | null;
  reason: string;
}

export interface RecheckResult {
  clear: boolean;
  /** Earlier findings the commits did not fully fix. */
  unfixed: PriorFinding[];
  /** Findings in the new commits. */
  added: Finding[];
  /** Files outside the findings' files that no finding's fix was shown to need. */
  unrelated: string[];
  recommendation: Recommendation;
  gate: Gate;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The files outside the findings' files that the model did not tie to a finding. A file it gave no answer for counts as unrelated. */
export function unrelatedFiles(outside: string[], scope: ScopeCheck[]): string[] {
  return outside.filter((file) => !scope.some((entry) => entry.file === file && entry.related));
}

/**
 * Clears only when every earlier finding is fixed, every file outside the findings' files was needed by a fix, and the
 * new commits add at most MAX_NEW_FINDINGS, all low severity. After a blockers-only review, the earlier findings are
 * only the ones that held the merge, and the new commits keep it from clearing only with a high severity finding.
 */
export function judge(prior: PriorFinding[], checks: FixCheck[], added: Finding[], outside: string[] = [], scope: ScopeCheck[] = [], gate: Gate = "all"): RecheckResult {
  if (gate === "blockers") return judgeBlockers(prior, checks, added, outside, scope);
  const unfixed = unfixedOf(prior, checks);
  const unrelated = unrelatedFiles(outside, scope);
  const worse = (severity: Severity) => [...unfixed, ...added].filter((finding) => finding.severity === severity).length;
  const high = worse("high");
  const medium = worse("medium");
  const clear = !unfixed.length && !unrelated.length && !high && !medium && added.length <= MAX_NEW_FINDINGS;
  const advice = clear ? "merge" : high ? "fix, then merge" : "merge and fast-follow";
  let explanation: string;
  if (clear) {
    explanation = `The new commits fix ${count(prior.length, "earlier finding")}${added.length ? ` and add ${count(added.length, "low severity finding")}, to fix in a follow-up PR rather than another push to this one` : " and add nothing of medium or high severity"}.`;
  } else if (high) {
    explanation = `${count(high, "high severity finding")} should be fixed first.`;
  } else if (medium) {
    explanation = `${count(medium, "medium severity finding")} can be fixed after the merge.`;
  } else if (unrelated.length) {
    explanation = unrelatedExplanation(unrelated);
  } else {
    explanation = `The new commits add ${count(added.length, "low severity finding")}, more than a recheck clears (${MAX_NEW_FINDINGS}). They can be fixed after the merge.`;
  }
  return { clear, unfixed, added, unrelated, recommendation: { advice, explanation }, gate };
}

/** The earlier findings the commits did not fully fix. A finding with no answer is open. */
function unfixedOf(prior: PriorFinding[], checks: FixCheck[]): PriorFinding[] {
  return prior.filter((finding) => (checks.find((check) => check.id === finding.id)?.state ?? "open") !== "fixed");
}

function unrelatedExplanation(unrelated: string[]): string {
  return `The new commits also change ${count(unrelated.length, "file")} that no earlier finding needed (${unrelated.slice(0, 3).map((file) => `\`${file}\``).join(", ")}${unrelated.length > 3 ? ", ..." : ""}), so a full review should read that change.`;
}

function judgeBlockers(prior: PriorFinding[], checks: FixCheck[], added: Finding[], outside: string[], scope: ScopeCheck[]): RecheckResult {
  const unfixed = unfixedOf(prior, checks);
  const unrelated = unrelatedFiles(outside, scope);
  const high = added.filter((finding) => finding.severity === "high").length;
  const clear = !unfixed.length && !unrelated.length && !high;
  let advice: Recommendation["advice"];
  let explanation: string;
  if (clear) {
    advice = "merge";
    const rest = added.length ? ` The new commits add ${count(added.length, "finding")} that ${added.length === 1 ? "does" : "do"} not hold the merge, for a follow-up PR rather than another push to this one.` : "";
    explanation = `The new commits fix ${prior.length === 1 ? "the finding" : `the ${prior.length} findings`} that held the merge.${rest}`;
  } else if (unfixed.length) {
    advice = "fix, then merge";
    explanation = `${count(unfixed.length, "finding")} that held the merge ${unfixed.length === 1 ? "is" : "are"} not fully fixed.`;
  } else if (high) {
    advice = "fix, then merge";
    explanation = `The new commits add ${count(high, "high severity finding")}, to fix first.`;
  } else {
    advice = "merge and fast-follow";
    explanation = unrelatedExplanation(unrelated);
  }
  return { clear, unfixed, added, unrelated, recommendation: { advice, explanation }, gate: "blockers" };
}

export interface RecheckReviewInput {
  baseSha: string;
  head: string;
  model: string;
  prior: PriorFinding[];
  checks: FixCheck[];
  /** Files outside the findings' files, and the model's answers about them. */
  outside?: string[];
  scope?: ScopeCheck[];
  result: RecheckResult;
}

/** Said on a clearing recheck, where an agent that reads findings as a to-do list would otherwise push another commit. */
export const CLEARED_NOTE = "> **Cleared: nothing to fix in this pull request.** Don't push for the findings below. A new commit leaves this recheck behind the head commit, a recheck is never rechecked, and the automatic merge stops until someone comments `/review`. Put them in a follow-up PR after the merge.";

function location(finding: Finding): string {
  return finding.start_line === finding.end_line ? `${finding.file}:${finding.start_line}` : `${finding.file}:${finding.start_line}-${finding.end_line}`;
}

const STATE_LABEL: Record<FixState, string> = { fixed: "Fixed", partly_fixed: "Partly fixed", open: "Not fixed" };

/**
 * The recheck's review body. It has the same heading, recommendation line and fit line as a full review, because
 * Auto-merge reads them in the same places, and names the full review it follows on a line of its own. Its fit line
 * repeats the full review's verdict, which a recheck cannot have changed by reading a few commits.
 */
export function buildRecheckReview(input: RecheckReviewInput): string {
  const { baseSha, head, model, prior, checks, result } = input;
  const base = baseSha.slice(0, 7);
  const sections = [
    `### Automated review\n\n${formatRecommendation(result.recommendation)}\n\nRecheck of ${base}..${head.slice(0, 7)} (${model}), read-only: it covers only the new commits and whether they fixed the earlier findings.${result.clear ? `\n\n${CLEARED_NOTE}` : ""}`,
    `#### Does this change belong in the project?\n\n**It fits the project.** Carried over from the full review of ${base}.`,
  ];
  // A fixed finding is one line, since the reader only needs to know it is done. Only what is still wrong gets the checker's reason.
  const earlier = prior.map((finding) => {
    const check = checks.find((entry) => entry.id === finding.id);
    const state = check?.state ?? "open";
    const line = `- ${state === "fixed" ? "✅" : "❌"} ${STATE_LABEL[state]}: **${finding.title.replace(/[.:]+$/, "")}.** \`${location(finding)}\``;
    return state !== "fixed" && check?.reason ? `${line} ${check.reason}` : line;
  });
  sections.push(`#### ${result.gate === "blockers" ? "Earlier findings that held the merge" : "Earlier findings"}\n\n${earlier.join("\n")}`);
  if (result.added.length) {
    const added = result.added.map((finding) => `- ${finding.severity === "high" ? "High" : finding.severity === "medium" ? "Medium" : "Low"}: **${finding.title.replace(/[.:]+$/, "")}.** \`${location(finding)}\` ${firstSentence(finding.detail)}`);
    // A clearing recheck's low findings are not work for this pull request: an agent that fixes them pushes a commit,
    // which leaves this recheck behind the head and stops the automatic merge. So they are collapsed and say so.
    sections.push(result.clear
      ? `#### New findings, not blocking\n\n<details>\n<summary>${count(added.length, result.gate === "blockers" ? "finding" : "low severity finding")}, for a follow-up PR after the merge</summary>\n\n${added.join("\n")}\n\n</details>`
      : `#### New findings\n\n${added.join("\n")}`);
  } else {
    sections.push("#### New findings\n\nNone.");
  }
  // Files a fix needed are not news, so they share one line. Only a change nothing asked for is listed.
  const outside = input.outside ?? [];
  if (outside.length) {
    const scope = input.scope ?? [];
    const unrelated = new Set(unrelatedFiles(outside, scope));
    const lines = outside.filter((file) => unrelated.has(file)).map((file) => {
      const reason = scope.find((entry) => entry.file === file)?.reason;
      return `- ❌ \`${file}\` Not tied to a finding${reason ? `: ${firstSentence(reason)}` : "."}`;
    });
    const needed = outside.length - unrelated.size;
    if (needed) lines.push(`- ✅ ${count(needed, "other file")} needed by a fix.`);
    sections.push(`#### Changes outside the findings' files\n\n${lines.join("\n")}`);
  }
  if (!result.clear) {
    sections.push(`> **The automatic recheck has stopped here.** After fixing the above, comment \`/review recheck\` or \`/review\`.`);
  }
  return `${sections.join("\n\n")}\n\n${recheckMarker(baseSha)}\n${MARKER}`;
}

/** The first sentence of a longer explanation, capped so one finding cannot take over the review. */
export function firstSentence(text: string, max = 220): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = flat.search(/[.!?](\s|$)/);
  const sentence = end === -1 ? flat : flat.slice(0, end + 1);
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

/** Names the full review a skipped recheck would have followed, so a workflow can tell that one was tried. */
export function skippedMarker(baseSha: string): string {
  return `<!-- rev-engine-recheck-skipped base=${baseSha} -->`;
}

/**
 * A comment for the pull request when a recheck cannot run, which says what to do instead. When the full review is
 * known, it carries a line naming it, so a push does not start another recheck of the same full review.
 */
export function skippedComment(reason: string, baseSha?: string): string {
  return `### Recheck skipped\n\n${reason}\n\nComment \`/review\` for a full review.${baseSha ? `\n\n${skippedMarker(baseSha)}` : ""}`;
}
