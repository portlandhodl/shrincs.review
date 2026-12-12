// Issue 1155: next-task kept offering lead-research questions that a merged null result already answered, and offered
// the same task again to accounts that had just released it. Now: next-task never re-offers a non-review task to
// someone whose lease on it ended without a submission (any release reason, or expiry); directed questions count
// fulfilled slots as load, so untouched questions come first; and a question answered on main leaves the directed
// class once two different people have released it as already-reported. Claiming by name still works. Runs on the
// repository policy. All IDs here are synthetic.
import { describe, expect, it } from "vitest";
import type { RecordFile, RepoContent, GraveyardFrontMatter, Tier } from "@shrincs/checker";
import { answeredOnMain, toolKey } from "../src/leases.ts";
import { refreshTier } from "../src/people.ts";
import { AGENT, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography", "engineering"], tools: ["python"] } };

function setTier(env: TestEnv, id: number, tier: Tier): void {
  env.ctx.governance.exceptions = [...env.ctx.governance.exceptions.filter((e) => e.id !== id), { id, login: `u${id}`, tier, reason: "test", issue: 1, granted_by: "u1", granted_at: "2000-01-01", expires: "2999-01-01" }];
  refreshTier(env.ctx, id);
}

function task(env: TestEnv, o: { id: string; kind: string; priority?: number; slots?: number }): void {
  const review = o.kind === "finding-review";
  env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at)
    VALUES (?, ?, 't', 's', 1, 'general', 'T1', ?, ?, 'by-outcome', 'open', 1, ?, 1, '[9300001]', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`)
    .run(o.id, o.kind, o.slots ?? 3, o.priority ?? 0, review ? `FND-${o.id.slice(5)}` : `ASK-${o.id.slice(5)}#question`, review ? "low" : null);
}

/**
 * Only the open tasks a test creates, and no records on main: the fixture's findings and graveyard records cite lease
 * IDs that a fresh test database issues again, which would make every task look answered.
 */
function blank(env: TestEnv): void {
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
  if (env.ctx.repo) env.ctx.repo = { ...env.ctx.repo, graveyard: [], findings: [] };
}

/** Thirty open finding reviews and two directed questions (priority 90 and 80, six slots each). */
function queue(env: TestEnv): void {
  blank(env);
  for (let i = 0; i < 30; i++) task(env, { id: `TASK-0098${String(i).padStart(2, "0")}`, kind: "finding-review" });
  task(env, { id: "TASK-009901", kind: "lead-research", priority: 90, slots: 6 });
  task(env, { id: "TASK-009902", kind: "lead-research", priority: 80, slots: 6 });
}

/** A merged null result on main for `subject`, optionally carrying the lease it was submitted under. */
function graveyard(env: TestEnv, id: string, subject: string, lease?: string): void {
  const repo = (env.ctx.repo ?? { graveyard: [], findings: [] }) as RepoContent;
  const rec = { path: `graveyard/${id}.md`, data: { id, type: "graveyard", kind: "null-result", subject, reason_code: "other", what_was_tried: "w", where_it_broke: "b", ...(lease ? { lease } : {}) }, body: "" } as unknown as RecordFile<GraveyardFrontMatter>;
  env.ctx.repo = { ...repo, graveyard: [...repo.graveyard, rec] } as RepoContent;
}

async function contributor(env: TestEnv, id: number): Promise<string> {
  const t = await env.signIn(id, `u${id}`);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  setTier(env, id, "T2");
  return t;
}

type Next = { lease?: { id: string }; task?: { id: string }; error?: string };
const nextTask = async (env: TestEnv, t: string): Promise<Next> => {
  env.clock.advance(11_000);
  return (await (await env.req("POST", "/api/v1/leases/next", { token: t, body: { agent: AGENT } })).json()) as Next;
};
const release = (env: TestEnv, t: string, lease: string, reason: string) => env.req("POST", `/api/v1/leases/${lease}/release`, { token: t, body: { reason } });
const note = (env: TestEnv, t: string, lease: string) => env.req("POST", `/api/v1/leases/${lease}/notes`, { token: t, body: { type: "outcome", content: "Already answered on main." } });

describe("answered directed questions (issue 1155)", () => {
  it("answeredOnMain matches a graveyard record by subject or by one of the task's leases", async () => {
    const env = makeEnv();
    queue(env);
    expect(answeredOnMain(env.ctx, "TASK-009901")).toBe(false);
    graveyard(env, "GRV-009901", "TASK-009901");
    expect(answeredOnMain(env.ctx, "TASK-009901")).toBe(true);

    const t = await contributor(env, 9_310_001);
    const r = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: "TASK-009902" } })).json()) as Next;
    expect(answeredOnMain(env.ctx, "TASK-009902")).toBe(false);
    graveyard(env, "GRV-009902", "CON-something-else", r.lease?.id); // subject is a concept, the lease ties it to the task
    expect(answeredOnMain(env.ctx, "TASK-009902")).toBe(true);
  });

  it("an answered question stays directed until two people have released it as already-reported", async () => {
    const env = makeEnv();
    queue(env);
    graveyard(env, "GRV-009901", "TASK-009901");
    task(env, { id: "TASK-009903", kind: "lead-research", priority: 70, slots: 6 }); // a third, lower-priority question
    // First bounce: one person says it is answered. Still directed (one bounce is not enough).
    const a = await contributor(env, 9_310_002);
    const la = await nextTask(env, a);
    expect(la.task?.id).toBe("TASK-009901");
    await note(env, a, la.lease?.id as string);
    expect((await release(env, a, la.lease?.id as string, "already-reported")).status).toBe(200);
    const b = await contributor(env, 9_310_003);
    const lb = await nextTask(env, b);
    expect(lb.task?.id).toBe("TASK-009901");
    // Second bounce by a different person: now it leaves the directed class.
    await note(env, b, lb.lease?.id as string);
    expect((await release(env, b, lb.lease?.id as string, "already-reported")).status).toBe(200);
    const c = await contributor(env, 9_310_007);
    const lc = await nextTask(env, c);
    expect(lc.task?.id).toBe("TASK-009902");
    // Unanswered questions keep the class even when bounced (no merged answer).
    const e2 = await contributor(env, 9_310_008);
    expect((await nextTask(env, e2)).task?.id).toBe("TASK-009903");
  });

  it("directed questions count fulfilled slots as load: an untouched question comes before an answered one", async () => {
    const env = makeEnv();
    blank(env);
    task(env, { id: "TASK-009901", kind: "lead-research", priority: 90, slots: 3 });
    task(env, { id: "TASK-009902", kind: "lead-research", priority: 80, slots: 3 });
    task(env, { id: "TASK-009801", kind: "finding-review" });
    const a = await contributor(env, 9_310_009);
    const la = await nextTask(env, a);
    expect(la.task?.id).toBe("TASK-009901");
    expect((await env.req("POST", `/api/v1/leases/${la.lease?.id}/submissions`, { token: a, body: { pr: 901 } })).status).toBe(200);
    // TASK-009901 now has one fulfilled slot and no active lease; TASK-009902 is untouched and comes first.
    const b = await contributor(env, 9_310_010);
    expect((await nextTask(env, b)).task?.id).toBe("TASK-009902");
  });

  it("next-task does not offer a task again to someone who released it as already-reported; claiming by name still works", async () => {
    const env = makeEnv();
    blank(env);
    task(env, { id: "TASK-009901", kind: "lead-research", priority: 90, slots: 6 });
    task(env, { id: "TASK-009801", kind: "finding-review" });
    const t = await contributor(env, 9_310_004);
    const first = await nextTask(env, t);
    expect(first.task?.id).toBe("TASK-009901");
    await note(env, t, first.lease?.id as string);
    expect((await release(env, t, first.lease?.id as string, "already-reported")).status).toBe(200);
    const again = await nextTask(env, t);
    expect(again.task?.id).toBe("TASK-009801");
    // Someone else still gets the question first (it is not answered on main here).
    const v = await contributor(env, 9_310_005);
    expect((await nextTask(env, v)).task?.id).toBe("TASK-009901");
    // The first person can still take it on purpose.
    await note(env, t, again.lease?.id as string);
    expect((await release(env, t, again.lease?.id as string, "time-exhausted")).status).toBe(200);
    const c = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: "TASK-009901" } })).json()) as { lease?: { id: string }; error?: string };
    expect(c.error).toBeUndefined();
    expect(c.lease?.id).toBeTruthy();
  });

  it("any release or expiry hides the task from that person in next-task", async () => {
    const env = makeEnv();
    blank(env);
    task(env, { id: "TASK-009901", kind: "lead-research", priority: 90, slots: 6 });
    task(env, { id: "TASK-009801", kind: "finding-review" });
    const t = await contributor(env, 9_310_006);
    const first = await nextTask(env, t);
    expect(first.task?.id).toBe("TASK-009901");
    await note(env, t, first.lease?.id as string);
    expect((await release(env, t, first.lease?.id as string, "time-exhausted")).status).toBe(200);
    expect((await nextTask(env, t)).task?.id).toBe("TASK-009801");
    // An expired lease counts the same way.
    const u = await contributor(env, 9_310_011);
    const lu = await nextTask(env, u);
    expect(lu.task?.id).toBe("TASK-009901");
    env.ctx.db.prepare("UPDATE leases SET state = 'expired', ended_at = ? WHERE id = ?").run("2026-01-01T00:00:00Z", lu.lease?.id as string);
    const again = await nextTask(env, u);
    expect(again.task?.id).not.toBe("TASK-009901");
  });
});

describe("tool names match by key, not by exact text", () => {
  it("toolKey folds spellings of the same tool together", () => {
    expect(["Python 3", "python", "python3", "Python3.12"].map(toolKey)).toEqual(["python", "python", "python", "python"]);
    expect(toolKey("regtest node built from PIN-R1-net-node")).toBe("regtest");
    expect(["Rust toolchain", "rust", "cargo"].map(toolKey)).toEqual(["rust", "rust", "rust"]);
    expect(["Lean 4", "lean"].map(toolKey)).toEqual(["lean", "lean"]);
    expect(["Rocq 9.2", "coq"].map(toolKey)).toEqual(["rocq", "rocq"]);
    expect(toolKey("none")).toBe("none");
    expect(toolKey("SageMath")).toBe("sagemath");
  });

  it("a profile saying python and regtest is offered a task that needs Python 3 and a regtest node", async () => {
    const env = makeEnv();
    blank(env);
    task(env, { id: "TASK-009901", kind: "lead-research", priority: 90, slots: 6 });
    env.ctx.db.prepare("UPDATE tasks SET tools = ? WHERE id = ?").run(JSON.stringify(["regtest node built from PIN-R1-net-node", "Python 3"]), "TASK-009901");
    task(env, { id: "TASK-009801", kind: "finding-review" });
    const t = await env.signIn(9_310_012, "u9310012");
    expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: { capability: { tracks: ["general"], tools: ["python", "regtest"] } } })).status).toBe(200);
    setTier(env, 9_310_012, "T2");
    expect((await nextTask(env, t)).task?.id).toBe("TASK-009901");
    // Without a regtest tool the task stays hidden.
    const u = await env.signIn(9_310_013, "u9310013");
    expect((await env.req("PUT", "/api/v1/me/profile", { token: u, body: { capability: { tracks: ["general"], tools: ["python"] } } })).status).toBe(200);
    setTier(env, 9_310_013, "T2");
    expect((await nextTask(env, u)).task?.id).toBe("TASK-009801");
  });
});
