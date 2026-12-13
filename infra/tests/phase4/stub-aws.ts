// Shared by the phase 4 script tests: temp dirs, PATH stubs, and a stub `aws` that serves job rows and results.
// The script tests are split over several files because each run of run-phase4.sh waits on poll timeouts and
// vitest runs files, not the tests of one file, in parallel.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const P4 = import.meta.dirname;

const roots: string[] = [];
export const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), `p4-${p}-`));
  roots.push(d);
  return d;
};
/** Remove every directory `tmp` made in this test file. Register with `afterAll`. */
export function cleanup() {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
}

export function stub(dir: string, name: string, body: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
}

export function run(cmd: string, args: string[], env: Record<string, string>, cwd?: string) {
  const r = spawnSync(cmd, args, { env, cwd, encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

export type Plain = string | number | boolean | null | Plain[] | { [k: string]: Plain };
export function ddb(v: Plain): unknown {
  if (typeof v === "string") return { S: v };
  if (typeof v === "number") return { N: String(v) };
  if (typeof v === "boolean") return { BOOL: v };
  if (v === null) return { NULL: true };
  if (Array.isArray(v)) return { L: v.map(ddb) };
  return { M: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, ddb(x)])) };
}

export function awsSandbox(rows: Record<string, Record<string, Plain>>, results: Record<string, Buffer> = {}) {
  const base = tmp("aws");
  const bin = join(base, "bin");
  const st = join(base, "state");
  mkdirSync(join(st, "rows"), { recursive: true });
  for (const [label, row] of Object.entries(rows)) {
    writeFileSync(join(st, "rows", `${label}.json`), JSON.stringify({ Item: (ddb({ kind: "job", job_id: `test-p4-${label}-x`, ...row }) as { M: unknown }).M }));
  }
  for (const [iid, blob] of Object.entries(results)) writeFileSync(join(st, `result-${iid}.tar.zst`), blob);
  stub(bin, "aws", `
S=${JSON.stringify(st)}
echo "$*" >> "$S/calls.log"
while [ "\${1:-}" = --region ] || [ "\${1:-}" = --output ]; do shift 2; done
svc=$1 op=$2; shift 2
case "$svc $op" in
  "sqs send-message") echo '{"MessageId":"m-1"}' ;;
  "iam get-role") echo '{"Role":{"RoleName":"shrincs-runner-io","RoleId":"AROAEXAMPLEROLEID0001"}}' ;;
  "dynamodb get-item")
    key=""; while [ $# -gt 0 ]; do [ "$1" = --key ] && key=$2; shift; done
    for f in "$S"/rows/*.json; do l=$(basename "$f" .json); case "$key" in *"p4-$l-"*) cat "$f"; exit 0 ;; esac; done
    echo '{}' ;;
  "s3 cp")
    src=""; dst=""; for a in "$@"; do case "$a" in s3://*) src=$a ;; --*) ;; *) dst=$a ;; esac; done
    iid=$(printf '%s' "$src" | sed -n 's|.*/results/AROAEXAMPLEROLEID0001:\\(i-[0-9a-f]*\\)/result.tar.zst$|\\1|p')
    [ -n "$iid" ] && [ -f "$S/result-$iid.tar.zst" ] || { echo "NoSuchKey $src" >&2; exit 1; }
    cp "$S/result-$iid.tar.zst" "$dst" ;;
  "ec2 describe-instances") echo '{"Reservations":[{"Instances":[{"State":{"Name":"terminated"},"MetadataOptions":{"HttpTokens":"required","HttpPutResponseHopLimit":1}}]}]}' ;;
  "ec2 get-console-output") echo '{"Output":""}' ;;
  "ec2 terminate-instances") echo '{"TerminatingInstances":[]}' ;;
  "logs filter-log-events")
    pat=""; while [ $# -gt 0 ]; do [ "$1" = --filter-pattern ] && pat=$2; shift; done
    pat=$(printf '%s' "$pat" | tr -d '"')
    if [ -n "$pat" ] && [ -f "$S/dispatcher.log" ] && grep -qF -- "$pat" "$S/dispatcher.log"; then echo '{"events":[{"message":"x"}]}'; else echo '{"events":[]}'; fi ;;
  *) echo "stub aws: unhandled $svc $op" >&2; exit 254 ;;
esac`);
  const fx = join(base, "fixtures");
  mkdirSync(fx);
  writeFileSync(join(fx, "fixtures.txt"), ["ok", "isolation", "sleep", "tarbomb-size", "tarbomb-inodes"].map((n, i) => `${n} ${String(i).repeat(64)} 100`).join("\n") + "\n");
  writeFileSync(join(base, "tofu.json"), "{}");
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: base, TOFU_OUTPUT_JSON: join(base, "tofu.json"), FIXTURES_DIR: fx, P4_POLL_SECONDS: "0.1", P4_JOB_TIMEOUT: "5",
    STAGING_BUCKET: "stg", RESULTS_BUCKET: "res", JOBS_QUEUE_URL: "https://sqs.us-east-1.amazonaws.com/111111111111/shrincs-review-jobs", AWS_REGION: "us-east-1",
  };
  return { env, evid: join(base, "evidence"), calls: () => readFileSync(join(st, "calls.log"), "utf8"), dispatcherLog: (t: string) => writeFileSync(join(st, "dispatcher.log"), t) };
}

export const OKIID = "i-0aaaaaaaaaaaaaaa1";
export const okManifest = { schema: "shrincs-result-1", instance_id: OKIID, job_type: "harness-untrusted", status: "passed", exit_code: 0, duration_s: 3 };

/** run-phase4.sh with the sandbox's environment and evidence directory. */
export const p4 = (args: string[], s: ReturnType<typeof awsSandbox>) => run("bash", [join(P4, "run-phase4.sh"), ...args, "--evidence-dir", s.evid], s.env);
