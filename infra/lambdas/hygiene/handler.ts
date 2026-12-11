// `hygiene` handler (03 §2.3 D, 01 §5.9): turns a normalized webhook event into one `shrincs-gate` check run,
// label changes, a close with a reason code, and (for finding PRs passing submission-gate) an intake event to the
// Task API. GitHub and Task API access are injected ports so this stays testable without network or AWS SDKs.
// The handler holds no LLM key and never posts PR comments (REQ-762): output is the check run + labels only.
import { parseFrontMatter } from "../../../checker/src/frontmatter.ts";
import type { Issue } from "../../../checker/src/issues.ts";
import type { Policy } from "../../../checker/src/policy.ts";
import { parseBranch, type CommitInput, type PrFile, type PrForm } from "../../../checker/src/pr.ts";
import type { TaskKind, Tier } from "../../../checker/src/model.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { evaluateGate, type Approval, type GateDecision, type LeaseVerification } from "./gate.ts";

export const CHECK_NAME = "shrincs-gate";

/** The hosted CI workflow and its merge-group job, whose result `shrincs-gate` carries for a merge group (ADR 0036). */
export const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
export const CI_MERGE_GROUP_JOB = "ci-merge-group";
/** `missing`: no `ci` run for the SHA yet. `pending`: a run exists and the job has not finished. */
export type MergeGroupCi = "success" | "failure" | "pending" | "missing";

export interface PrDetails {
  number: number;
  head_sha: string;
  head_ref: string;
  title: string;
  body: string | null;
  author_id: number;
  author_login: string;
  /** `open` / `closed` from GitHub; review events carry no PR state, so they check this. */
  state?: string;
  /** GitHub's count of changed files; the file listing stops at 3000. Unknown counts as incomplete. */
  changed_files?: number;
}

export interface GithubPort {
  getPr(number: number): Promise<PrDetails>;
  listCommits(number: number): Promise<CommitInput[]>;
  listFiles(number: number): Promise<PrFile[]>;
  /** File text at a commit; undefined when missing or not text. */
  readFile(sha: string, path: string): Promise<string | undefined>;
  listApprovals(number: number): Promise<{ user_id: number }[]>;
  /** PRs for a head SHA in a merge_group batch; `headRef` is the queue branch when the event is not a merge_group. */
  prsForMergeGroup(headSha: string, headRef?: string): Promise<number[]>;
  /** The `ci-merge-group` job of the newest `ci` merge_group run on this SHA (ADR 0036). */
  mergeGroupCi(headSha: string): Promise<MergeGroupCi>;
  isMaintainer(userId: number): Promise<boolean>;
  /** `pending` posts the run as in progress, so the merge queue waits for a later completed run (ADR 0036). */
  postCheckRun(run: { name: string; head_sha: string; conclusion: "success" | "failure" | "pending"; output: { title: string; summary: string } }): Promise<void>;
  setLabels(number: number, change: { add: string[]; remove: string[] }): Promise<void>;
  close(number: number, reason: string): Promise<void>;
}

export interface LeaseVerifyResponse {
  valid: boolean;
  reason: string;
  in_grace?: boolean;
  holder_tier?: string;
  kind?: string;
  reserved_ids?: string[];
}

export interface TaskApiPort {
  /** GET /internal/leases/verify (HMAC). Throws when the API is unreachable. */
  verifyLease(q: { lease: string; holder: number; finding?: string }): Promise<LeaseVerifyResponse>;
  /** POST /internal/events (HMAC). */
  postEvent(ev: Record<string, unknown>): Promise<void>;
  /** Contributor tier and open PR count, from the API's people/prs tables. Throws when unreachable. */
  /** `open_prs_limit`: the per-person limit when a throughput profile raises it (ADR 0020); else the tier default. */
  person(id: number): Promise<{ tier: Tier; open_prs: number; open_prs_limit?: number }>;
  /** Tier and involvement of each approver with this PR's subject (REQ-813). */
  approvers(pr: number, ids: number[], subject?: { author: number; commits: CommitInput[] }): Promise<{ user_id: number; tier: Tier; involved: boolean }[]>;
}

export interface HygieneDeps {
  policy: Policy;
  github: GithubPort;
  api: TaskApiPort;
  /** `validate` on the merged tree, restricted to changed paths. */
  validateTree(headSha: string, paths: string[]): Promise<Issue[]>;
  repoUrl: string; // https://github.com/<CONTENT_REPO>, from configuration (ADR 0001)
  /**
   * ADR 0036: a merge group's `shrincs-gate` also requires the hosted `ci-merge-group` job to pass. The gate posts it in
   * progress and completes it on the `ci` run's `workflow_run.completed`. Off: the gate decides from the PRs alone.
   */
  foldMergeGroupCi?: boolean;
}

/**
 * Parse the fenced `key: value` blocks of the PR template (.github/pull_request_template.md).
 * `none` and empty values are treated as absent. Unknown keys are ignored.
 */
export function parsePrForm(body: string): PrForm {
  const out: PrForm = {};
  const keys = new Set<keyof PrForm>(["task", "lease", "finding", "review", "subject"]);
  for (const block of body.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    for (const ln of (block[1] ?? "").split("\n")) {
      const m = /^\s*([a-z_]+)\s*:\s*(\S*)\s*$/.exec(ln);
      if (!m) continue;
      const k = m[1] as keyof PrForm;
      const v = m[2] ?? "";
      if (keys.has(k) && v !== "" && v !== "none") out[k] = v;
    }
  }
  return out;
}

async function verify(deps: HygieneDeps, pr: PrDetails): Promise<LeaseVerification> {
  const b = parseBranch(pr.head_ref);
  if (!b?.lease) return { status: "none" };
  let r: LeaseVerifyResponse;
  try {
    r = await deps.api.verifyLease({ lease: b.lease, holder: pr.author_id, finding: b.finding });
  } catch {
    return { status: "unreachable" };
  }
  const kind = r.kind as TaskKind | undefined;
  if (r.reason === "finding-id-not-reserved") return { status: "active", lease: b.lease, owns_finding_id: false, task_kind: kind };
  if (!r.valid) return { status: "none", lease: b.lease, task_kind: kind };
  return { status: r.in_grace ? "grace" : "active", lease: b.lease, owns_finding_id: b.finding ? true : undefined, task_kind: kind };
}

const TEXT = /\.(?:md|ya?ml|json|txt|lean|v|toml|csv)$/;

async function evaluatePr(deps: HygieneDeps, event: "pull_request" | "merge_group", number: number): Promise<{ pr: PrDetails; decision: GateDecision }> {
  const gh = deps.github;
  const pr = await gh.getPr(number);
  const [commits, files, rawApprovals, lease] = await Promise.all([gh.listCommits(number), gh.listFiles(number), gh.listApprovals(number), verify(deps, pr)]);
  const maintainer = await gh.isMaintainer(pr.author_id);
  let author: { tier: Tier; open_prs: number; open_prs_limit?: number };
  try {
    author = await deps.api.person(pr.author_id);
  } catch {
    // Unknown tier when the API is down: treat as T1 so the PR is marked (lease-unverified) rather than closed.
    author = { tier: "T1", open_prs: 0 };
  }
  const ids = rawApprovals.map((a) => a.user_id);
  let approvals: Approval[] = [];
  if (ids.length > 0) {
    // Fails closed: when the API cannot answer, no approval counts.
    const info = await deps.api.approvers(number, ids, { author: pr.author_id, commits }).catch(() => []);
    approvals = await Promise.all(info.map(async (a) => ({ ...a, maintainer: await gh.isMaintainer(a.user_id) })));
  }
  const changed = files.filter((f) => f.status !== "removed");
  const contents: Record<string, string> = {};
  for (const f of changed) {
    if (!TEXT.test(f.path)) continue;
    const t = await gh.readFile(pr.head_sha, f.path);
    if (t !== undefined) contents[f.path] = t;
  }
  const treeIssues = await deps.validateTree(pr.head_sha, changed.map((f) => f.path));
  const body = pr.body ?? "";
  const decision = evaluateGate({
    event,
    pr: { number, head_sha: pr.head_sha, branch: pr.head_ref, title: pr.title, body, author_id: pr.author_id, author_login: pr.author_login },
    commits, files, filesIncomplete: pr.changed_files === undefined || files.length < pr.changed_files,
    contents, form: parsePrForm(body), author: { ...author, maintainer }, lease, approvals, treeIssues,
    orchestrator: pr.head_ref.startsWith("orchestrator/"),
  }, deps.policy);
  return { pr, decision };
}

/** Check-run text is built only from structured fields (REQ-577): reason codes, rule IDs and paths. */
export function checkOutput(d: GateDecision): { title: string; summary: string } {
  const lines = [`status: ${d.summary.status}`, `reasons: ${d.summary.reasons.join(", ")}`, `errors: ${d.summary.error_count}`, `flags: ${d.summary.flag_count}`];
  for (const i of d.issues.slice(0, 50)) lines.push(`- ${i.rule} ${JSON.stringify(i.path)}`);
  if (d.issues.length > 50) lines.push(`- (+${d.issues.length - 50} more)`);
  return { title: `${CHECK_NAME}: ${d.conclusion}`, summary: "```\n" + lines.join("\n") + "\n```" };
}

async function intakeEvent(deps: HygieneDeps, pr: PrDetails, d: GateDecision): Promise<Record<string, unknown>> {
  const ev: Record<string, unknown> = {
    type: "pr.opened", pr: pr.number, author: pr.author_id, author_login: pr.author_login,
    lease: parseBranch(pr.head_ref)?.lease ?? null, checks: d.conclusion === "success" ? "passing" : "failing",
    pr_url: `${deps.repoUrl}/pull/${pr.number}`,
  };
  if (d.intake) {
    const text = await deps.github.readFile(pr.head_sha, `findings/${d.intake.finding_id}/finding.md`);
    if (text !== undefined) {
      try {
        const { data, body } = parseFrontMatter(text);
        ev.submission_gate = "passed";
        ev.finding = {
          id: d.intake.finding_id, title: String(data.title ?? ""), claim: String(data.claim ?? ""), body,
          finding_type: String(data.finding_type ?? ""), claimed_severity: String(data.claimed_severity ?? ""),
        };
      } catch {
        ev.submission_gate = "failed";
      }
    }
  }
  return ev;
}

export interface HygieneResult {
  evaluated: number[];
  closed: number[];
  intake: string[];
  /** Set when nothing could be evaluated, e.g. `base-missing` before the default branch exists (ADR 5062). */
  skipped?: "base-missing";
}

/**
 * One check run on the synthetic merge-group SHA: success only when every PR in the batch passes and, with
 * `foldMergeGroupCi`, the hosted `ci-merge-group` job passed on that SHA (ADR 0036). While that job has not reported,
 * the run is posted in progress: the queue waits, and its check timeout fails the group if CI never reports.
 */
async function gateMergeGroup(deps: HygieneDeps, headSha: string, headRef: string | undefined, res: HygieneResult): Promise<void> {
  const nums = await deps.github.prsForMergeGroup(headSha, headRef);
  const decisions = await Promise.all(nums.map((n) => evaluatePr(deps, "merge_group", n)));
  const failing = decisions.filter((x) => x.decision.conclusion === "failure").map((x) => x.pr.number);
  res.evaluated = nums;
  const post = async (ci: MergeGroupCi | "not-folded") => {
    const conclusion = failing.length > 0 || ci === "failure" ? "failure" : ci === "pending" || ci === "missing" ? "pending" : "success";
    const lines = [`prs: ${nums.join(", ")}`, `failing: ${failing.join(", ") || "none"}`];
    if (ci !== "not-folded") lines.push(`${CI_MERGE_GROUP_JOB}: ${ci}`);
    await deps.github.postCheckRun({
      name: CHECK_NAME, head_sha: headSha, conclusion,
      output: { title: `${CHECK_NAME}: merge group`, summary: "```\n" + lines.join("\n") + "\n```" },
    });
    return conclusion;
  };
  const ci: MergeGroupCi | "not-folded" = deps.foldMergeGroupCi && failing.length === 0 ? await deps.github.mergeGroupCi(headSha) : "not-folded";
  if ((await post(ci)) !== "pending") return;
  // The ci run may have finished (and its completed event been handled) while this in-progress run was being posted;
  // the newest run is the one GitHub counts, so look once more and complete it rather than wait for the timeout.
  const again = await deps.github.mergeGroupCi(headSha);
  if (again !== "pending" && again !== "missing") await post(again);
}

/** Review actions that change which approvals count, so the gate (e.g. `platform-approval-required`) is re-run. */
export const REVIEW_REEVALUATE = /^pull_request_review\.(?:submitted|dismissed)$/;

/**
 * Entry point for `pull_request.*`, `pull_request_review.submitted|dismissed`, `merge_group.checks_requested` and
 * (with `foldMergeGroupCi`) `workflow_run.completed` events routed to `hygiene`.
 */
export async function handleHygiene(event: NormalizedEvent, deps: HygieneDeps): Promise<HygieneResult> {
  const res: HygieneResult = { evaluated: [], closed: [], intake: [] };
  if (event.review && REVIEW_REEVALUATE.test(event.kind)) {
    // A maintainer approval (or a dismissal) changes the approvals the gate counts: re-post `shrincs-gate` and the
    // labels for the PR's current head. No close and no intake here; those stay on pull_request events.
    const n = event.review.pr;
    if (!Number.isInteger(n) || n <= 0) return res;
    // A plain comment review changes no approval (listApprovals ignores COMMENTED), so it costs no API calls.
    if (event.kind === "pull_request_review.submitted" && event.review.state.toLowerCase() === "commented") return res;
    const current = await deps.github.getPr(n);
    if (current.state !== undefined && current.state !== "open") return res;
    const { pr, decision } = await evaluatePr(deps, "pull_request", n);
    res.evaluated.push(pr.number);
    await deps.github.postCheckRun({ name: CHECK_NAME, head_sha: pr.head_sha, conclusion: decision.conclusion, output: checkOutput(decision) });
    if (decision.labels.add.length || decision.labels.remove.length) await deps.github.setLabels(pr.number, decision.labels);
    return res;
  }
  if (event.merge_group) {
    await gateMergeGroup(deps, event.merge_group.head_sha, undefined, res);
    return res;
  }
  const w = event.workflow_run;
  if (w && event.kind === "workflow_run.completed") {
    // ADR 0036: the `ci` run on a merge group finished, so complete that group's in-progress `shrincs-gate`.
    if (!deps.foldMergeGroupCi || w.path !== CI_WORKFLOW_PATH || w.event !== "merge_group" || !/^[0-9a-f]{40}$/.test(w.head_sha)) return res;
    await gateMergeGroup(deps, w.head_sha, w.head_branch, res);
    return res;
  }
  if (!event.pr || !/^pull_request\.(?:opened|reopened|synchronize|edited|ready_for_review|labeled|unlabeled)$/.test(event.kind)) return res;
  if (event.pr.state !== "open") return res;
  const { pr, decision } = await evaluatePr(deps, "pull_request", event.pr.number);
  res.evaluated.push(pr.number);
  await deps.github.postCheckRun({ name: CHECK_NAME, head_sha: pr.head_sha, conclusion: decision.conclusion, output: checkOutput(decision) });
  if (decision.labels.add.length || decision.labels.remove.length) await deps.github.setLabels(pr.number, decision.labels);
  if (decision.close) {
    await deps.github.close(pr.number, decision.close);
    res.closed.push(pr.number);
  }
  // Record the PR with the Task API (REQ-1211 intake only once submission-gate passed; never for closed PRs).
  if (!decision.close && /^pull_request\.(?:opened|reopened|synchronize|edited)$/.test(event.kind)) {
    const ev = await intakeEvent(deps, pr, decision);
    if (event.kind === "pull_request.synchronize") ev.type = "pr.synchronized";
    try {
      await deps.api.postEvent(ev);
      if (ev.submission_gate === "passed") res.intake.push(decision.intake!.finding_id);
    } catch {
      // The reconciler sweeper retries from GitHub state (REQ-741); never fail the check for this.
    }
  }
  return res;
}
