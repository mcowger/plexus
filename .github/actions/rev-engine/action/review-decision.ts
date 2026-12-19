import { MARKER as REVIEW_MARKER, type EncodedFindings } from "./comments.ts";

// The posting step owns this footer. Review prose is untrusted.
const PREFIX = "<!-- rev-engine-decision:";
const FOOTER = /^<!-- rev-engine-decision:([A-Za-z0-9+/=]+) -->$/;
const SHA = /^[0-9a-f]{40}$/;
const ADVICE = ["merge", "merge and fast-follow", "fix, then merge", "needs a maintainer's decision", "ship it", "not safe to merge"] as const;
export type Advice = typeof ADVICE[number];

export interface ReviewIdentity {
  repo: string;
  pr: number;
}

interface Decision extends ReviewIdentity {
  v: 1;
  head: string;
  mode: "human" | "agent" | "recheck";
  advice: Advice | null;
  fits: boolean;
  base: string | null;
  findings?: EncodedFindings | null;
  /** "blockers" when the review recorded only the findings that hold the merge. Absent otherwise. */
  gate?: "blockers";
  /** With gate "blockers", the files of the findings the review listed as advice. */
  advice_files?: string[];
}

export interface Recommendation {
  advice: Advice;
  explanation: string;
}

export function formatRecommendation({ advice, explanation }: Recommendation): string {
  return `**Recommendation: ${advice}.** ${explanation}`;
}

// Use a byte budget below GitHub's character limit to leave room for Unicode and the footer.
const MAX_BODY_BYTES = 65_000;

export function withDecision(body: string, decision: Omit<Decision, "v">): string {
  const prose = body.replaceAll(PREFIX, "&lt;!-- rev-engine-decision:").trimEnd();
  const footer = (value: Omit<Decision, "v">) => `\n\n${PREFIX}${Buffer.from(JSON.stringify({ ...value, v: 1 })).toString("base64")} -->`;
  const initial = prose + footer(decision);
  if (Buffer.byteLength(initial) <= MAX_BODY_BYTES) return initial;

  // An incomplete display cannot serve as an approval or a base for an automatic recheck.
  const advice = decision.mode === "agent" ? null : "needs a maintainer's decision";
  const ending = `\n\n${REVIEW_MARKER}${footer({ ...decision, advice })}`;
  const notice = "> This review was shortened to fit GitHub. Read the run artifact before deciding whether to merge.\n\n";
  const available = MAX_BODY_BYTES - Buffer.byteLength(notice + ending);
  if (available < 0) throw new Error("review decision record exceeds the GitHub review size limit");
  const excerpt = new TextDecoder().decode(Buffer.from(prose).subarray(0, available), { stream: true });
  return notice + excerpt.trimEnd() + ending;
}

export function readDecision(body: string, identity: ReviewIdentity, head: string): Decision | null {
  const lines = body.trimEnd().split(/\r?\n/);
  const payload = lines.at(-1)?.match(FOOTER)?.[1];
  if (!payload || lines.filter((line) => line.includes(PREFIX)).length !== 1) return null;
  try {
    const decision = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as Decision;
    if (decision.v !== 1 || decision.repo !== identity.repo || decision.pr !== identity.pr || decision.head !== head || !SHA.test(head)) return null;
    if (!["human", "agent", "recheck"].includes(decision.mode) || typeof decision.fits !== "boolean") return null;
    if (decision.advice !== null && !ADVICE.includes(decision.advice)) return null;
    if (decision.mode === "recheck" ? typeof decision.base !== "string" || !SHA.test(decision.base) || decision.base === head : decision.base !== null) return null;
    if (decision.gate !== undefined && (decision.gate !== "blockers" || decision.mode !== "human")) return null;
    if (decision.advice_files !== undefined && (decision.gate !== "blockers" || !Array.isArray(decision.advice_files)
      || decision.advice_files.some((file) => typeof file !== "string" || !file))) return null;
    if (decision.findings != null) {
      const { findings, truncated } = decision.findings;
      if (decision.mode !== "human" || typeof truncated !== "boolean" || !Array.isArray(findings) || !findings.length) return null;
      if (findings.some((item) => !item || typeof item.file !== "string" || typeof item.title !== "string" || typeof item.detail !== "string"
        || !Number.isInteger(item.start_line) || item.start_line < 1 || !Number.isInteger(item.end_line) || item.end_line < item.start_line
        || !["high", "medium", "low"].includes(item.severity))) return null;
    }
    return decision;
  } catch {
    return null;
  }
}
