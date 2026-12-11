# 0036 — `shrincs-gate` carries the merge-group CI result

Status: PROPOSED (operator request 2026-12-11: record PRs should not need a maintainer to approve each fork's workflow
run). Amends ADR 0027 and takes up the option ADR 5092 left open. Needs the owner's acceptance.
Date: 2026-12-11
Spec references: 03 §2.3 D (Ruleset M), §2.3 E; 01 §5.9 table (`ci-merge-group` "Yes (on merge_group)"), OQ-09;
ADR 0027, ADR 5092.

## Context
- ADR 0027 made `ci-merge-group` a required check on Ruleset M so that a red merge group can't land (the #236 break).
- A ruleset required check also applies to the PR. On a PR the job is skipped and counts as passing, but only once the
  workflow run exists, and a fork PR's run waits for a maintainer's "Approve and run". The repository requires that
  approval for all outside contributors (`all_external_contributors`); ADR 0027 assumed first-time contributors only.
  Record PRs #311 and #313–#322 sat BLOCKED with `shrincs-gate` green until each run was approved by hand.
- No GitHub setting removes the approval entirely, and approving runs automatically would need `actions: write` on the
  App, a new permission.

## Decision
1. **Ruleset M requires `shrincs-gate` only** (`require_ci_merge_group = false`). Nothing hosted is required on a PR,
   so fork PRs never wait for a workflow-run approval.
2. **`hygiene` folds the hosted result into the merge group's `shrincs-gate`** when `MERGE_GROUP_CI=fold`
   (`hygiene_merge_group_ci = "fold"`):
   - On `merge_group.checks_requested` it checks every PR in the group as before. If one fails, the run fails at once.
     Otherwise it reads the `ci-merge-group` job of the newest `ci` (`.github/workflows/ci.yml`) merge_group run on
     the group's SHA. Passed: success. Failed, or the run finished without that job: failure. Not finished, or no run
     yet: `shrincs-gate` is posted **in progress**.
   - On `workflow_run.completed` for that workflow and a `merge_group` event, it re-checks the group's PRs (found from
     the queue branch and a compare against the base branch) and the job, and posts the completed run.
   - It reads the job through the API (`actions: read`, which the App already has) rather than trusting the event.
   - After posting an in-progress run it reads the job once more: if the `ci` run finished meanwhile (its completed event
     handled first), it completes the run instead of leaving the newest one pending.
3. The queue's check timeout (60 minutes) fails a group whose CI never reports, so a lost event costs a retry and never
   lets a batch through.

## Rollout
1. Deploy with `hygiene_merge_group_ci = "fold"` while `require_ci_merge_group` is still `true`. Both checks then gate the
   queue. Watch one merge group: its `shrincs-gate` should go in progress, then succeed after `ci-merge-group`.
   This also confirms that `workflow_run` events for merge-group runs reach `hygiene` (the App subscribes to
   `workflow_run`; checked on the live installation 2026-12-11).
2. Then set `require_ci_merge_group = false` in an `enable_github` session.
3. To back out, set `require_ci_merge_group = true` first, then `hygiene_merge_group_ci = "off"`.
   `infra/tests/policy/merge-group-check.test.ts` refuses an example config that drops the ruleset check without the fold.

## Trade-offs
- **No new permission, no `pull_request_target`, no clicks.** The real job still runs on every merge group, so record
  PRs stay protected (the #236 case).
- **The PR-side `check` job (full suite with e2e) still waits for approval on fork PRs.** It was never required and stays
  informational: contributors see it only once someone approves it.
- **One more API pair per merge group event** (workflow runs by SHA, the run's jobs), within hygiene's call budget.
- **The App's view decides.** If `hygiene` is down, groups time out and retry instead of landing, as with any
  `shrincs-gate` outage.
- Platform PRs are unchanged: they go through the admin bypass and never meet the queue.

## Consequences
- `hygiene` handles `workflow_run.completed` (the router already sends it there). New port method `mergeGroupCi`;
  `postCheckRun` can post an in-progress run.
- `infra/modules/github-app-broker` passes `MERGE_GROUP_CI`; `envs/prod` exposes `hygiene_merge_group_ci` (default
  `"off"`); the launch example sets `"fold"` and `require_ci_merge_group = false`.
