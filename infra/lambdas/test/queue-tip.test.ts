// isQueueTip reads every page of gh-readonly-queue refs: a queue holding 100+ refs must not refuse every PR gate.
import { describe, expect, it } from "vitest";
import { QUEUE_REF_MAX_PAGES, isQueueTip } from "../hygiene/queue-identity.ts";
import type { GitHubClient } from "../lib/github.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const BASE = "https://api.github.com/repos/o/r/git/matching-refs/heads/gh-readonly-queue/main/";

/** A fake client serving `total` refs, 100 per page, with GitHub-style Link headers. */
function client(total: number, opts: { pages?: number } = {}) {
  const calls: (string | undefined)[] = [];
  const pageCount = opts.pages ?? Math.max(1, Math.ceil(total / 100));
  const gh = {
    repo: "o/r",
    async request(_method: string, _path: string, o: { url?: string } = {}) {
      calls.push(o.url);
      const page = o.url ? Number(new URL(o.url).searchParams.get("page")) : 1;
      const data = Array.from({ length: Math.max(0, Math.min(100, total - (page - 1) * 100)) }, (_, i) => ({ object: { sha: sha((page - 1) * 100 + i + 1) } }));
      const headers = new Headers(page < pageCount ? { link: `<${BASE}?per_page=100&page=${page + 1}>; rel="next"` } : {});
      return { status: 200, headers, data };
    },
  };
  return { gh: gh as unknown as GitHubClient, calls };
}

describe("isQueueTip", () => {
  it("finds a merge-group SHA on a later page", async () => {
    const { gh, calls } = client(125);
    expect(await isQueueTip(gh, sha(120))).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("answers false after reading every page, including exactly 100 refs on one page", async () => {
    expect(await isQueueTip(client(125).gh, sha(999))).toBe(false);
    expect(await isQueueTip(client(100).gh, sha(999))).toBe(false);
  });

  it("stops at the first page that holds the SHA", async () => {
    const { gh, calls } = client(250);
    expect(await isQueueTip(gh, sha(3))).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("still fails closed when the listing has more pages than it reads", async () => {
    const { gh } = client((QUEUE_REF_MAX_PAGES + 1) * 100, { pages: QUEUE_REF_MAX_PAGES + 1 });
    await expect(isQueueTip(gh, sha(999_999))).rejects.toThrow("Incomplete merge queue ref listing");
  });

  it("rejects a malformed listing or SHA", async () => {
    const bad = { repo: "o/r", request: async () => ({ status: 200, headers: new Headers(), data: { not: "a list" } }) } as unknown as GitHubClient;
    await expect(isQueueTip(bad, sha(1))).rejects.toThrow("Invalid merge queue ref listing");
    const badSha = { repo: "o/r", request: async () => ({ status: 200, headers: new Headers(), data: [{ object: { sha: "xyz" } }] }) } as unknown as GitHubClient;
    await expect(isQueueTip(badSha, sha(1))).rejects.toThrow("Invalid merge queue ref SHA");
  });
});
