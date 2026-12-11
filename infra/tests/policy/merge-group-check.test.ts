// ADR 0027 (ACCEPTED): `ci-merge-group` can be made a required check on Ruleset M behind a variable that defaults
// to the ADR 5092 behaviour (only `shrincs-gate` required).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INFRA, read, resources, stripComments } from "./hcl.ts";

const code = (p: string) => stripComments(read(join(INFRA, p)));
const varDefault = (p: string, name: string) =>
  new RegExp(`variable\\s+"${name}"\\s*\\{[\\s\\S]*?\\n\\s*default\\s*=\\s*([^\\n]+)`).exec(code(p))?.[1]?.trim();

describe("ci-merge-group as a required check (ADR 0027)", () => {
  const main = resources(code("modules/github/main.tf"), "github_repository_ruleset").find((r) => r.name === "main")!.body;
  it("is off by default in the module and in prod", () => {
    expect(varDefault("modules/github/variables.tf", "require_ci_merge_group")).toBe("false");
    expect(varDefault("envs/prod/variables.tf", "require_ci_merge_group")).toBe("false");
  });
  it("keeps shrincs-gate unconditional and adds ci-merge-group only behind the variable", () => {
    expect(main).toMatch(/required_check\s*\{\s*context\s*=\s*var\.required_check\s*integration_id\s*=\s*var\.bot_app_id/);
    expect(main).toMatch(/dynamic\s+"required_check"\s*\{\s*for_each\s*=\s*var\.require_ci_merge_group\s*\?\s*\[1\]\s*:\s*\[\]/);
    expect(main).toMatch(/context\s*=\s*var\.ci_merge_group_check/);
    expect(varDefault("modules/github/variables.tf", "ci_merge_group_check")).toBe('"ci-merge-group"');
  });
  it("prod passes the switch through, and the job of that name exists on merge_group", () => {
    expect(code("envs/prod/main.tf")).toMatch(/require_ci_merge_group\s*=\s*var\.require_ci_merge_group/);
    const ci = readFileSync(join(INFRA, "../.github/workflows/ci.yml"), "utf8");
    expect(ci).toMatch(/\n  ci-merge-group:\n    if: github\.event_name == 'merge_group'/);
  });
});

describe("ci-merge-group carried by shrincs-gate (ADR 0036)", () => {
  const example = read(join(INFRA, "envs/prod/launch.tfvars.example"));
  it("never drops the hosted check from the ruleset without the gate carrying it", () => {
    const required = /^require_ci_merge_group = true\b/m.test(example);
    const folded = /^hygiene_merge_group_ci = "fold"/m.test(example);
    expect(required || folded).toBe(true);
    expect(folded).toBe(true);
  });
  it("is off by default and reaches the hygiene Lambda as MERGE_GROUP_CI", () => {
    expect(varDefault("envs/prod/variables.tf", "hygiene_merge_group_ci")).toBe('"off"');
    expect(varDefault("modules/github-app-broker/variables.tf", "hygiene_merge_group_ci")).toBe('"off"');
    expect(code("envs/prod/main.tf")).toMatch(/hygiene_merge_group_ci\s*=\s*var\.hygiene_merge_group_ci/);
    expect(code("modules/github-app-broker/main.tf")).toMatch(/MERGE_GROUP_CI\s*=\s*var\.hygiene_merge_group_ci/);
  });
  it("names the workflow and job the gate reads", () => {
    const handler = readFileSync(join(INFRA, "lambdas/hygiene/handler.ts"), "utf8");
    expect(handler).toMatch(/CI_WORKFLOW_PATH = "\.github\/workflows\/ci\.yml"/);
    expect(handler).toMatch(/CI_MERGE_GROUP_JOB = "ci-merge-group"/);
  });
});
