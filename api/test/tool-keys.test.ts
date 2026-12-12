// Tool names are free text in tasks ("Python 3", "regtest node built from PIN-R1-net-node") and in profiles
// ("python", "regtest"). Eligibility compares them by key (toolKey), so a task is not hidden from someone whose
// profile spells the same tool another way. Runs on the repository policy. All IDs here are synthetic.
import { describe, expect, it } from "vitest";
import type { Tier } from "@shrincs/checker";
import { toolKey } from "../src/leases.ts";
import { refreshTier } from "../src/people.ts";
import { AGENT, makeEnv, type TestEnv } from "./helpers.ts";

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

/** Only the open tasks a test creates, and no records on main that could mark them answered. */
function blank(env: TestEnv): void {
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
  if (env.ctx.repo) env.ctx.repo = { ...env.ctx.repo, graveyard: [], findings: [] };
}

function needs(env: TestEnv, id: string, tools: string[]): void {
  env.ctx.db.prepare("UPDATE tasks SET tools = ? WHERE id = ?").run(JSON.stringify(tools), id);
}

async function contributor(env: TestEnv, id: number, tools: string[]): Promise<string> {
  const t = await env.signIn(id, `u${id}`);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: { capability: { tracks: ["general"], tools } } })).status).toBe(200);
  setTier(env, id, "T2");
  return t;
}

type Next = { lease?: { id: string }; task?: { id: string }; error?: string; reason?: string };
const nextTask = async (env: TestEnv, t: string): Promise<Next> => {
  env.clock.advance(11_000);
  return (await (await env.req("POST", "/api/v1/leases/next", { token: t, body: { agent: AGENT } })).json()) as Next;
};
const claim = async (env: TestEnv, t: string, task: string): Promise<{ status: number; body: Next }> => {
  env.clock.advance(11_000);
  const r = await env.req("POST", "/api/v1/leases/claim", { token: t, body: { task, agent: AGENT } });
  return { status: r.status, body: (await r.json()) as Next };
};

describe("tool names match by key, not by exact text", () => {
  it("toolKey folds spellings of the same tool together and keeps different tools apart", () => {
    expect(["Python 3", "python", "python3", "Python3.12", " PYTHON "].map(toolKey)).toEqual(["python", "python", "python", "python", "python"]);
    expect(toolKey("regtest node built from PIN-R1-net-node")).toBe("regtest");
    expect(["Rust toolchain", "rust", "cargo"].map(toolKey)).toEqual(["rust", "rust", "rust"]);
    expect(["Lean 4", "lean"].map(toolKey)).toEqual(["lean", "lean"]);
    expect(["Rocq 9.2", "coq"].map(toolKey)).toEqual(["rocq", "rocq"]);
    expect(toolKey("none")).toBe("none");
    expect(toolKey("SageMath")).toBe("sagemath");
    expect(toolKey("Sage-Math  10")).toBe("sage math 10");
    // A keyword must be a whole word: these are not Lean, Bun, Rust or Python.
    expect(["boolean solver", "bundler", "rustic", "pythonic"].map(toolKey)).toEqual(["boolean solver", "bundler", "rustic", "pythonic"]);
  });

  it("a profile saying python and regtest is offered a task that needs Python 3 and a regtest node", async () => {
    const env = makeEnv();
    blank(env);
    task(env, { id: "TASK-009901", kind: "lead-research", priority: 90, slots: 6 });
    needs(env, "TASK-009901", ["regtest node built from PIN-R1-net-node", "Python 3"]);
    task(env, { id: "TASK-009801", kind: "finding-review" });
    expect((await nextTask(env, await contributor(env, 9_310_012, ["python", "regtest"]))).task?.id).toBe("TASK-009901");
    // The exact spelling keeps working.
    expect((await nextTask(env, await contributor(env, 9_310_014, ["Python 3", "regtest node built from PIN-R1-net-node"]))).task?.id).toBe("TASK-009901");
    // Without a regtest tool the task stays hidden.
    expect((await nextTask(env, await contributor(env, 9_310_013, ["python"]))).task?.id).toBe("TASK-009801");
  });

  it("a claim by name follows the same rule", async () => {
    const env = makeEnv();
    blank(env);
    task(env, { id: "TASK-009902", kind: "lead-research", priority: 90, slots: 6 });
    needs(env, "TASK-009902", ["Python 3", "none"]);
    expect((await claim(env, await contributor(env, 9_310_015, ["python3"]), "TASK-009902")).body.task?.id).toBe("TASK-009902");
    const refused = await claim(env, await contributor(env, 9_310_016, ["rust"]), "TASK-009902");
    expect(refused.body.task).toBeUndefined();
    expect(JSON.stringify(refused.body)).toContain("tools");
  });
});
