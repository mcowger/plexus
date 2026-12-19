// Turns a findings file into the parts of one GitHub pull request review:
// comments on lines the diff shows, and a summary for everything else.

import { formatRecommendation, type Advice, type Recommendation } from "./review-decision.ts";

export type Severity = "high" | "medium" | "low";

export interface Finding {
  file: string;
  start_line: number;
  end_line: number;
  severity: Severity;
  kind?: string;
  title: string;
  detail: string;
  /** Verifier votes that confirmed the finding, and votes cast, when the reviewer records them. */
  confirmed?: number;
  checks?: number;
}

export interface Fit {
  verdict: string;
  summary: string;
  question?: string;
  reasons: Array<{ point: string; source: string; detail?: string }>;
}

export interface MergeVerdict {
  verdict: string;
  summary?: string;
  blocking?: number[];
}

/** A review comment in the form the GitHub API takes. */
export interface LineComment {
  path: string;
  line: number;
  side: "RIGHT";
  start_line?: number;
  start_side?: "RIGHT";
  body: string;
}

/** A comment already on the pull request. `line` is null once the code under it has changed. */
export interface ExistingComment {
  id?: number;
  path: string;
  line: number | null;
  start_line: number | null;
  body: string;
  html_url?: string;
}

/** For each file, the line ranges at head that each hunk of the diff shows. */
export type Hunks = Map<string, Array<[number, number]>>;

/** Marks a comment as written by this action, so a later run can recognise it. */
export const MARKER = "<!-- rev-engine -->";
/** The marker comments carried before RevEngine dropped "prime" from its name. They are still recognised, never written. */
export const LEGACY_MARKER = "<!-- rev-engine-prime -->";

/** Whether a review or comment body carries this action's marker, new or legacy. */
export function hasMarker(body: string): boolean {
  return body.includes(MARKER) || body.includes(LEGACY_MARKER);
}

/** Keeps the block well inside GitHub's size limit for a review body. */
const MAX_FINDINGS_BLOCK_CHARS = 20_000;
const MAX_ENCODED_TITLE_CHARS = 200;
const MAX_ENCODED_DETAIL_CHARS = 500;

export interface EncodedFindings {
  findings: Finding[];
  /** True when findings were left out to fit, so a recheck cannot be sure it saw them all. */
  truncated: boolean;
}

/** The findings a later recheck must account for, bounded to fit in the decision record. */
function collectRecheckFindings(findings: Finding[], blockers: ReadonlySet<Finding>): EncodedFindings | null {
  const serious = findings.filter((finding) => finding.severity !== "low" || blockers.has(finding));
  if (!serious.length) return null;
  const encodedSize = (kept: Finding[]): number => 4 * Math.ceil(Buffer.byteLength(JSON.stringify({ truncated: true, findings: kept })) / 3);
  const kept: Finding[] = [];
  let truncated = false;
  for (const finding of serious) {
    const entry: Finding = {
      file: finding.file, start_line: finding.start_line, end_line: finding.end_line, severity: finding.severity,
      title: finding.title.slice(0, MAX_ENCODED_TITLE_CHARS), detail: finding.detail.slice(0, MAX_ENCODED_DETAIL_CHARS),
    };
    if (encodedSize([...kept, entry]) > MAX_FINDINGS_BLOCK_CHARS) {
      truncated = true;
      break;
    }
    kept.push(entry);
  }
  return { findings: kept, truncated };
}

const VERDICTS: Record<string, string> = {
  fits: "It fits the project",
  fits_with_concerns: "It fits, with concerns",
  does_not_fit: "It does not fit the project",
  unclear: "The project states too little to tell",
};

/** GitHub accepts a comment only on a line that a hunk shows, so record what each hunk covers at head. */
export function parseHunks(diff: string): Hunks {
  const hunks: Hunks = new Map();
  let ranges: Array<[number, number]> | null = null;
  let inHeader = false;
  for (const text of diff.split("\n")) {
    if (text.startsWith("diff --git ")) {
      ranges = null;
      inHeader = true;
      continue;
    }
    if (inHeader && text.startsWith("+++ ")) {
      const path = text.slice(4).trim().replace(/^"|"$/g, "");
      if (path !== "/dev/null") {
        ranges = [];
        hunks.set(path.replace(/^b\//, ""), ranges);
      }
      continue;
    }
    const hunk = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      inHeader = false;
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (ranges && count > 0) ranges.push([start, start + count - 1]);
    }
  }
  return hunks;
}

/**
 * Where a finding's comment can go: its own lines when one hunk shows them all,
 * otherwise the part of them a hunk does show. Null when no hunk shows any of them.
 */
export function place(finding: Finding, hunks: Hunks): { line: number; startLine: number | null } | null {
  const start = Math.min(finding.start_line, finding.end_line);
  const end = Math.max(finding.start_line, finding.end_line);
  for (const [first, last] of hunks.get(finding.file) ?? []) {
    if (end < first || start > last) continue;
    const from = Math.max(start, first);
    const to = Math.min(end, last);
    return { line: to, startLine: from < to ? from : null };
  }
  return null;
}

const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
const SEVERITY_LABEL: Record<Severity, string> = { high: "High", medium: "Medium", low: "Low" };
const KIND_LABEL: Record<string, string> = { defect: "bug", test: "test coverage", documentation: "documentation", maintainability: "maintainability" };

/** "Medium severity, bug", with the kind when the reviewer gave one. */
function rating(finding: Finding): string {
  const kind = KIND_LABEL[finding.kind ?? ""];
  return `${SEVERITY_LABEL[finding.severity]} severity${kind ? `, ${kind}` : ""}`;
}
/** Keeps a long list of collapsed findings inside the size GitHub allows for a review. */
const MAX_LISTED_DETAIL_CHARS = 1_500;

function titled(finding: Finding): string {
  const title = finding.title.replace(/[.:]+$/, "");
  return finding.detail && finding.detail !== finding.title ? `**${title}.** ${finding.detail}` : `**${title}.**`;
}

export function commentBody(finding: Finding): string {
  const title = finding.title.replace(/[.:]+$/, "");
  const detail = finding.detail && finding.detail !== finding.title ? `\n\n${finding.detail}` : "";
  return `**${rating(finding)}. ${title}.**${detail}\n\n${MARKER}`;
}

/**
 * How alike two texts are in their words, from 0 to 1. A copy of textSimilarity in
 * src/findings.ts, because this folder is mounted on its own; a test keeps the two equal.
 */
export function textSimilarity(a: string, b: string): number {
  const first = new Set(a.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);
  const second = new Set(b.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);
  if (!first.size || !second.size) return 0;
  let shared = 0;
  for (const word of first) if (second.has(word)) shared += 1;
  return shared / (first.size + second.size - shared);
}

/** The same threshold dedupe in src/findings.ts uses for two findings in nearly the same words. */
const REPEAT_SIMILARITY = 0.45;

/** An earlier comment's title and detail, without its severity label and marker. */
function commentText(body: string): string {
  return body.replace(LEGACY_MARKER, "").replace(MARKER, "").replace(/^\s*\*\*(high|medium|low) severity(, [\w -]+)?\.\s*/i, "");
}

/**
 * The earlier comment of this action that already raised this finding: on overlapping
 * lines of the same file and in nearly the same words. A comment whose thread is
 * settled, resolved or answered with a decision, does not count, because the verifier
 * judges repeats of decided findings and a new problem on those lines must be shown.
 */
export function earlierComment(finding: Finding, existing: ExistingComment[], settled: Set<number> = new Set()): ExistingComment | null {
  const start = Math.min(finding.start_line, finding.end_line);
  const end = Math.max(finding.start_line, finding.end_line);
  return existing.find((comment) => {
    if (comment.path !== finding.file || comment.line === null || !hasMarker(comment.body)) return false;
    if (comment.id !== undefined && settled.has(comment.id)) return false;
    if ((comment.start_line ?? comment.line) > end || comment.line < start) return false;
    return textSimilarity(`${finding.title} ${finding.detail}`, commentText(comment.body)) >= REPEAT_SIMILARITY;
  }) ?? null;
}

export interface ReviewParts {
  body: string;
  comments: LineComment[];
  recheckFindings?: EncodedFindings | null;
  advice?: Advice;
  /** With blockers-only, the files of the findings listed as advice, so a recheck counts a fix there as on a finding's file. */
  adviceFiles?: string[];
  /** "blockers" when only the findings that hold the merge, every high severity finding among them, got comments and were recorded for a recheck. */
  gate?: "blockers";
}

export interface ReviewInput {
  findings: Finding[];
  fit: Fit | null;
  mergeVerdict?: MergeVerdict | null;
  hunks: Hunks;
  existing: ExistingComment[];
  /** Ids of earlier comments whose threads are resolved or answered with a decision. */
  settled?: Set<number>;
  head: string;
  model: string;
  /** Findings at least this severe get a comment. The rest are listed collapsed in the summary. */
  minSeverity: Severity;
  /** Cap on comments. Findings past it join the collapsed list. */
  maxComments: number;
  /** Ids of earlier decided findings that this review's verifier found repeated, one per finding left out. */
  decided?: string[];
  /**
   * Comment only on the findings that hold the merge, and record only those for a recheck: the ones the merge verdict
   * says must be fixed first, and every high severity finding, which can turn a "ship it" into "fix, then merge". The
   * rest are listed in the summary as advice. min-severity and max-findings do not apply. Without a merge verdict,
   * every finding is posted as usual.
   */
  blockersOnly?: boolean;
}

function location(finding: Finding): string {
  return finding.start_line === finding.end_line ? `${finding.file}:${finding.start_line}` : `${finding.file}:${finding.start_line}-${finding.end_line}`;
}

/** The first `count` sentences of a text, and the rest. */
function sentences(text: string, count: number): { lead: string; rest: string } {
  // A sentence ends at a stop followed by a space, so "AGENTS.md" or "v1.2" stays whole.
  const parts = text.trim().split(/(?<=[.!?])\s+/);
  return { lead: parts.slice(0, count).join(" "), rest: parts.slice(count).join(" ") };
}

/**
 * The verdict and a short summary in view, and the reasons with their sources and
 * evidence collapsed, so a person can skim it and an agent can still read all of it.
 */
function fitSection(fit: Fit): string {
  const { lead, rest } = sentences(fit.summary, 2);
  const reasons = fit.reasons.map((reason) => `- ${reason.point}${reason.detail ? ` ${reason.detail}` : ""}${reason.source ? ` (${reason.source})` : ""}`);
  const more = [...(rest ? [rest] : []), ...(reasons.length ? [reasons.join("\n")] : [])];
  const why = reasons.length ? count(reasons.length, "reason") + " with sources" : "More";
  return `#### Does this change belong in the project?\n\n**${VERDICTS[fit.verdict] ?? fit.verdict}.** ${lead}${more.length ? `\n\n<details>\n<summary>${why}</summary>\n\n${more.join("\n\n")}\n\n</details>` : ""}`;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function listed(finding: Finding): string {
  const text = titled(finding);
  const cut = text.length > MAX_LISTED_DETAIL_CHARS ? `${text.slice(0, MAX_LISTED_DETAIL_CHARS)}...` : text;
  return `- ${rating(finding)}, \`${location(finding)}\`. ${cut.replace(/\s*\n+\s*/g, " ")}`;
}

/** Why a fit verdict other than "fits" needs a maintainer, in a few words. */
const FIT_QUESTION: Record<string, string> = {
  fits_with_concerns: "The change belongs, but part of it needs a maintainer's call",
  does_not_fit: "The change may not belong in the project",
  unclear: "The project states too little to tell whether the change belongs",
};

const MERGE_ADVICE: Partial<Record<string, Advice>> = {
  ship_it: "ship it",
  fix_first: "fix, then merge",
  not_safe: "not safe to merge",
};

/**
 * One line of merge advice: the reviewer's merge verdict when it gave one, and otherwise plain
 * rules from the findings. A question about whether the change belongs comes before either.
 */
export function recommendation(findings: Finding[], fit: Fit | null, mergeVerdict?: MergeVerdict | null): Recommendation {
  const high = findings.filter((finding) => finding.severity === "high").length;
  const medium = findings.filter((finding) => finding.severity === "medium").length;
  if (fit && fit.verdict !== "fits") {
    const why = FIT_QUESTION[fit.verdict] ?? "The assessment below questions whether the change belongs in the project";
    const explanation = fit.question
      ? `${fit.question.trim()}${high ? ` Separately, ${count(high, "high severity finding")} should be fixed in any case.` : ""}`
      : `${why}${high ? `, and ${count(high, "high severity finding")} should be fixed in any case` : ""}.`;
    return { advice: "needs a maintainer's decision", explanation };
  }
  const verdictAdvice = mergeVerdict && MERGE_ADVICE[mergeVerdict.verdict];
  if (verdictAdvice) return { advice: verdictAdvice, explanation: mergeVerdict.summary?.trim() || "Nothing the review found has to be fixed first." };
  if (high) return { advice: "fix, then merge", explanation: `${count(high, "high severity finding")} should be fixed first.` };
  if (medium) return { advice: "merge and fast-follow", explanation: `${count(medium, "medium severity finding")} can be fixed after the merge.` };
  return { advice: "merge", explanation: "The review found nothing of medium or high severity." };
}

const MAX_ADVICE_FILES = 50;
const MAX_ADVICE_FILE_CHARS = 300;

/** The distinct files of the advice findings, bounded to fit in the decision record. A file past the bounds is left out. */
export function adviceFilesOf(findings: Finding[]): string[] {
  return [...new Set(findings.map((finding) => finding.file))].filter((file) => file.length <= MAX_ADVICE_FILE_CHARS).slice(0, MAX_ADVICE_FILES);
}

/**
 * With blockers-only, every high severity finding holds the merge, whatever the merge verdict said, so a review that
 * shows only blockers can never hide one. A verdict that held nothing becomes "fix_first" when there is one.
 */
export function withHighBlockers(verdict: MergeVerdict, findings: Finding[]): MergeVerdict {
  const blocking = new Set(verdict.verdict === "ship_it" ? [] : verdict.blocking ?? []);
  const highs = findings.flatMap((finding, index) => finding.severity === "high" && !blocking.has(index) ? [index] : []);
  if (!highs.length) return verdict;
  const added = `${highs.length === 1 ? "A high severity finding holds" : `${highs.length} high severity findings hold`} the merge.`;
  const summary = verdict.verdict === "ship_it" ? added : [verdict.summary?.trim(), `${highs.length === 1 ? "A high severity finding also holds" : `${highs.length} high severity findings also hold`} it.`].filter(Boolean).join(" ");
  return { ...verdict, verdict: verdict.verdict === "ship_it" ? "fix_first" : verdict.verdict, summary, blocking: [...blocking, ...highs].sort((a, b) => a - b) };
}

/**
 * `links` holds the address of each line comment, in the order of the comments
 * this returns. They exist only once the review is posted, so the review is
 * built once without them and its summary is rebuilt with them afterwards.
 */
export function buildReview(rawInput: ReviewInput, links: Array<string | undefined> = []): ReviewParts {
  const gated = Boolean(rawInput.blockersOnly && rawInput.mergeVerdict && MERGE_ADVICE[rawInput.mergeVerdict.verdict]);
  const input = gated ? { ...rawInput, mergeVerdict: withHighBlockers(rawInput.mergeVerdict!, rawInput.findings) } : rawInput;
  const blocking = new Set<Finding>();
  if (input.mergeVerdict?.verdict === "fix_first" || input.mergeVerdict?.verdict === "not_safe") {
    for (const index of input.mergeVerdict.blocking ?? []) {
      const finding = input.findings[index];
      if (finding) blocking.add(finding);
    }
  }
  // The findings arrive most severe first, so the cap keeps the most severe.
  const serious = gated
    ? input.findings.filter((finding) => blocking.has(finding))
    : input.findings.filter((finding) => SEVERITY_RANK[finding.severity] <= SEVERITY_RANK[input.minSeverity]);
  // A blocker is never cut by the cap on comments, so it can never be listed as advice.
  const shown = gated ? serious : serious.slice(0, input.maxComments);
  const collapsed = input.findings.filter((finding) => !shown.includes(finding));
  // A finding an open earlier comment already raised is listed with a link to it, never dropped.
  const repeats = shown.flatMap((finding) => {
    const earlier = earlierComment(finding, input.existing, input.settled);
    return earlier ? [{ finding, earlier }] : [];
  });
  const fresh = shown.filter((finding) => !repeats.some((repeat) => repeat.finding === finding));
  const comments: LineComment[] = [];
  const placed: Finding[] = [];
  const unplaced: Finding[] = [];
  for (const finding of fresh) {
    const spot = place(finding, input.hunks);
    if (!spot) {
      unplaced.push(finding);
      continue;
    }
    placed.push(finding);
    comments.push({
      path: finding.file, line: spot.line, side: "RIGHT",
      ...(spot.startLine === null ? {} : { start_line: spot.startLine, start_side: "RIGHT" as const }),
      body: commentBody(finding),
    });
  }

  const level = input.minSeverity === "high" ? "high severity" : input.minSeverity === "medium" ? "medium or high severity" : "any severity";
  const decision = recommendation(input.findings, input.fit, input.mergeVerdict);
  const sections = [`### Automated review\n\n${formatRecommendation(decision)}\n\nReviewed commit ${input.head.slice(0, 7)} with ${input.model}, by reading the code. It did not run the code or look at the checks.`];
  if (input.fit) sections.push(fitSection(input.fit));

  if (blocking.size) {
    sections.push(`#### Merge blockers\n\n${[...blocking].map((finding) => `- ${finding.title} (\`${location(finding)}\`)`).join("\n")}`);
  }

  const lines: string[] = [];
  if (!shown.length) lines.push(gated ? "No findings hold the merge." : `No findings of ${level}.`);
  if (placed.length) {
    const items = placed.map((finding, index) => {
      const title = finding.title.replace(/[.:]+$/, "");
      return `- ${rating(finding)}. ${links[index] ? `[${title}](${links[index]})` : title}.`;
    });
    const which = gated ? `${count(placed.length, "finding")} that ${placed.length === 1 ? "holds" : "hold"} the merge` : `${count(placed.length, "finding")} of ${level}`;
    lines.push(`${which}, see the inline ${placed.length === 1 ? "comment" : "comments"}:\n\n${items.join("\n")}`);
  }
  if (repeats.length) {
    const items = repeats.map(({ finding, earlier }) => `${listed(finding)} Already raised in ${earlier.html_url ? `[this comment](${earlier.html_url})` : "an earlier comment"}.`);
    const one = repeats.length === 1;
    lines.push(`<details>\n<summary>${count(repeats.length, "finding")} ${one ? "was" : "were"} not commented again because an earlier review's open comment on the same lines already ${one ? "raises it" : "raises them"}</summary>\n\n${items.join("\n")}\n\n</details>`);
  }
  const decided = input.decided ?? [];
  if (decided.length) lines.push(`${count(decided.length, "finding")} ${decided.length === 1 ? "was" : "were"} left out as already decided by the maintainer in an earlier round (${[...new Set(decided)].join(", ")}).`);
  if (unplaced.length) {
    // These have no comment to click through to, so the titles are in view and the details one click away.
    const titles = unplaced.map((finding) => `- ${rating(finding)}. ${finding.title.replace(/[.:]+$/, "")}. \`${location(finding)}\``);
    lines.push(`${count(unplaced.length, "finding")} about lines the diff does not show:\n\n${titles.join("\n")}\n\n<details>\n<summary>Details of ${unplaced.length === 1 ? "this finding" : `these ${unplaced.length} findings`}</summary>\n\n${unplaced.map(listed).join("\n")}\n\n</details>`);
  }
  if (collapsed.length) {
    const one = collapsed.length === 1;
    const summary = gated
      ? `${count(collapsed.length, "more finding")} that ${one ? "does" : "do"} not hold the merge, advice to take up or leave`
      : `${count(collapsed.length, "more finding")}, ${serious.length > shown.length ? "less severe or past the limit on comments" : "less severe"}`;
    lines.push(`<details>\n<summary>${summary}</summary>\n\n${collapsed.map(listed).join("\n")}\n\n</details>`);
  }
  sections.push(`#### Findings\n\n${lines.join("\n\n")}`);
  const recorded = gated ? input.findings.filter((finding) => blocking.has(finding)) : input.findings;
  return {
    body: `${sections.join("\n\n")}\n\n${MARKER}`, comments, recheckFindings: collectRecheckFindings(recorded, blocking), advice: decision.advice,
    ...(gated ? { gate: "blockers" as const, adviceFiles: adviceFilesOf(input.findings.filter((finding) => !blocking.has(finding))) } : {}),
  };
}

/** The same review with every comment moved into the summary, for when GitHub rejects a line. */
export function withoutLineComments(parts: ReviewParts): ReviewParts {
  if (!parts.comments.length) return parts;
  const moved = parts.comments.map((comment) => `- \`${comment.path}:${comment.start_line ? `${comment.start_line}-` : ""}${comment.line}\` ${comment.body.replace(MARKER, "").trim().replace(/\n+/g, " ")}`).join("\n");
  return { body: `${parts.body.replace(MARKER, "").trim()}\n\nGitHub did not accept the comments on lines, so they are listed here:\n\n${moved}\n\n${MARKER}`, comments: [], recheckFindings: parts.recheckFindings, advice: parts.advice, ...(parts.gate ? { gate: parts.gate, adviceFiles: parts.adviceFiles } : {}) };
}

/** Room under GitHub's limit of 65,536 characters for a review body. */
const MAX_BODY_CHARS = 60_000;

export interface AgentReviewInput {
  findings: Finding[];
  head: string;
  model: string;
  /** Ids of earlier decided findings that this review's verifier found repeated, one per finding left out. */
  decided?: string[];
}

function votes(finding: Finding): string {
  return finding.checks ? `, confirmed by ${finding.confirmed ?? 0} of ${finding.checks} checks` : "";
}

/**
 * The review for an agent that manages the pull request. Every finding is in the summary,
 * most severe first, with its severity and votes, and there are no line comments, so people
 * see one comment and the agent gets the whole list. Findings past GitHub's size limit are counted.
 */
export function buildAgentReview(input: AgentReviewInput): ReviewParts {
  const intro = `### Automated review for agents\n\n${formatRecommendation(recommendation(input.findings, null))}\n\nReviewed commit ${input.head.slice(0, 7)} with ${input.model}, by reading the code. It did not run the code or look at the checks. Every finding the verifiers did not reject is listed, most severe first, so an agent can work through the list and decide what to fix.`;
  const items: string[] = [];
  let size = intro.length + 1_000;
  let left = 0;
  input.findings.forEach((finding, index) => {
    const text = titled(finding);
    const cut = text.length > MAX_LISTED_DETAIL_CHARS ? `${text.slice(0, MAX_LISTED_DETAIL_CHARS)}...` : text;
    const item = `${index + 1}. ${rating(finding)}${votes(finding)}, \`${location(finding)}\`. ${cut.replace(/\s*\n+\s*/g, " ")}`;
    if (size + item.length > MAX_BODY_CHARS) {
      left += 1;
      return;
    }
    items.push(item);
    size += item.length + 1;
  });
  const severities = (["high", "medium", "low"] as Severity[])
    .map((severity) => [severity, input.findings.filter((finding) => finding.severity === severity).length] as const)
    .filter(([, n]) => n > 0).map(([severity, n]) => `${n} ${severity}`).join(", ");
  const lines = [input.findings.length ? `${count(input.findings.length, "finding")} (${severities}):\n\n${items.join("\n")}` : "No findings."];
  if (left) lines.push(`${count(left, "more finding")} did not fit in one review. The run's saved review has all of them.`);
  const decided = input.decided ?? [];
  if (decided.length) lines.push(`${count(decided.length, "finding")} ${decided.length === 1 ? "was" : "were"} left out as already decided by the maintainer in an earlier round (${[...new Set(decided)].join(", ")}).`);
  return { body: `${intro}\n\n#### Findings\n\n${lines.join("\n\n")}\n\n${MARKER}`, comments: [] };
}
