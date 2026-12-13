// run-phase4.sh against a stub `aws`: the eligibility case. In its own file because it runs the script several
// times through poll timeouts; see phase4/stub-aws.ts.
import { afterAll, describe, expect, it } from "vitest";
import { awsSandbox, cleanup, p4 } from "./phase4/stub-aws.ts";

afterAll(cleanup);

describe("run-phase4.sh (stub aws)", () => {
  it("eligibility: the two expected reasons -> PASS; swapped -> FAIL; missing args -> FAIL", () => {
    const args = ["eligibility", "--pr", "7", "--approved-sha", "a".repeat(40), "--other-sha", "b".repeat(40), "--author-id", "999999"];
    const good = awsSandbox({
      "elig-other": { state: "FAILED", reason: "not-eligible:below-entry-bar" },
      "elig-approved": { state: "DONE", reason: "eligible:maintainer-approved-sha" },
    });
    const r = p4(args, good);
    expect(r.out).toMatch(/^PASS eligibility /m);
    expect(r.code).toBe(0);
    expect(good.calls()).toContain(`"eligibility":{"pr":7,"head_sha":"${"b".repeat(40)}","author_id":999999}`);
    const bad = awsSandbox({
      "elig-other": { state: "DONE", reason: "eligible:ok" },
      "elig-approved": { state: "DONE", reason: "eligible:maintainer-approved-sha" },
    });
    expect(p4(args, bad).out).toMatch(/^FAIL eligibility /m);
    for (const [reason, hint] of [["rejected:not-configured", /no test person configured; set runner_test_person_ids = \[999999\]/], ["rejected:author-not-allowed", /--author-id 999999 is not in runner_test_person_ids/]] as const) {
      const rej = awsSandbox({});
      rej.dispatcherLog(`dispatcher: done {"out":["${reason}"]}\n`);
      const x = p4(args, rej);
      expect(x.out).toMatch(new RegExp(`^FAIL eligibility dispatcher ${reason}: `, "m"));
      expect(x.out).toMatch(hint);
      expect(x.code).toBe(1);
    }
    const none = p4(["eligibility"], bad);
    expect(none.out).toMatch(/^FAIL eligibility needs --pr/m);
    expect(none.code).toBe(1);
  }, 90_000); // five stub-aws runs of the script; slow under the full parallel suite
});
