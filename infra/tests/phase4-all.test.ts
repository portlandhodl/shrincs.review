// run-phase4.sh against a stub `aws`: `all` without a full environment. In its own file because it runs every case of the script
// through its poll timeouts; see phase4/stub-aws.ts.
import { afterAll, describe, expect, it } from "vitest";
import { awsSandbox, cleanup, p4 } from "./phase4/stub-aws.ts";

afterAll(cleanup);

describe("run-phase4.sh (stub aws)", () => {
  it("all without a full environment is NO-GO, never GO", () => {
    const s = awsSandbox({});
    const r = p4(["all"], s);
    expect(r.out).toContain("PHASE4 NO-GO");
    expect(r.out).not.toMatch(/^PHASE4 GO$/m);
    expect(r.code).toBe(1);
  }, 120_000);
});
