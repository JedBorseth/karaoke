---

name: ship-pr
description: Publish and land finished work in this repo. Use at the end of every task that changes files here, without being asked; skip it only for read-only work or when the user says not to push, not to merge, draft only, or local only. Commits to a branch, opens a pull request, enables auto-merge, waits for every CI check to pass, fixes failures, rebases onto main, and squash-merges.
---

# Ship a pull request

Every piece of work that changes files in this repository ends merged into `main`. Run this skill when the work is done, without waiting for another prompt.

Skip the skill, or stop at the step the user names, when:

- the task was read-only (questions, investigations, reviews);
- the user said not to commit, not to push, not to merge, draft only, local only, or "hold".

In those cases, say in the final reply what you left unpublished.

## Repository facts

- Default branch: `main`. A ruleset ("Protect main") blocks direct pushes, force-pushes and deletion, and requires a pull request whose `CI passed` check succeeded. No approving review is required. GitHub auto-merge waits for the check.
- Merge method: squash. The repository deletes the head branch after a merge, so do not pass `--delete-branch` (it fails in a worktree because `main` is checked out elsewhere).
- CI is one workflow, `CI` (`.github/workflows/ci.yml`): Biome lint/format, `tsc`, Vitest, and a smoke test that boots the real server (`.github/scripts/smoke.sh`). Its last job, `CI passed`, passes only when every other job did; that is the check the ruleset requires. Add jobs to the gate's `needs`, never to the ruleset.
- The repository is public. Keep machine names, hostnames, local paths and secrets out of commits, PR titles and PR bodies.
- Other people and agents land their own PRs. Merge one PR at a time and rebase onto the latest `main` before you merge.

## Steps

### 1. Commit on a branch

If you are on `main`, create a branch first (`git switch -c <short-topic>`). Agents in T3 Code may already have a `t3/...` branch; use it.

Commit with a message that says what changed and why, in the imperative ("Add song search by artist"). End the message with the attribution trailer your harness gives you, if any.

### 2. Run the local checks

```sh
pnpm check                    # typecheck, Biome, Vitest
.github/scripts/smoke.sh      # if you touched startup, routing or main.ts
```

`pnpm lint:fix` fixes formatting. Fix every failure before you push.

### 3. Rebase and push

```sh
git fetch origin
git rebase origin/main
git push --force-with-lease -u origin HEAD
```

Resolve conflicts by keeping both sides' intent. Never drop someone else's work to make a rebase pass. Rerun step 2 if the rebase changed files you touched.

### 4. Open the pull request and enable auto-merge

If a PR for the branch already exists (`gh pr view`), reuse it. Otherwise:

```sh
gh pr create --base main --title "<what changed, plain words>" --body-file <file>
```

The body has a short summary of what changed and why, a "Testing" section listing what you ran, any new dependencies, and `Closes #<N>` for the issue you claimed with the [claim-issue](../claim-issue/SKILL.md) skill. End it with the PR attribution line your harness gives you, if any. Do not open it as a draft.

In T3 Code, link the PR to the thread with `link_pull_request` right after you create it.

Then turn on auto-merge, so GitHub squash-merges as soon as `CI passed` succeeds:

```sh
gh pr merge <number> --auto --squash
```

Skip auto-merge if the user asked you to hold the PR.

### 5. Wait for every check

- In T3 Code: call `watch_pull_request` on the PR and end your turn. You are woken when checks finish. Do not poll, sleep, or run `gh pr checks --watch` there. On every wake, run `gh pr checks <number>`; if anything is still pending, end your turn again.
- Elsewhere: `gh pr checks <number> --watch --fail-fast --interval 15`, with a timeout of at least 15 minutes.

The checks are done when every check on the current head commit has finished. If none are listed yet, the workflow has not registered; wait, do not treat that as green.

### 6. Fix failures

1. Read the failure: `gh run view <run-id> --log-failed` (find run IDs with `gh pr checks <number>`).
2. Fix the cause in code, commit, push, and go back to step 5.

If a failure is clearly unrelated to your change (a runner outage, a network timeout), rerun it once with `gh run rerun <run-id> --failed`. If it fails again, treat it as real.

Never disable, skip, or weaken a check, lint rule, or test to get green. If a check is broken on `main` itself, fix it in this PR and say so in the body.

### 7. Make sure the PR is current, then merge

Before the merge, check that `main` has not moved since your last push:

```sh
git fetch origin
git merge-base --is-ancestor origin/main HEAD && echo current || echo behind
```

If it is behind, go back to step 3; CI must pass on the rebased commit.

Do not merge if the PR is a draft, has a "changes requested" review, or the user asked you to hold it.

Auto-merge usually lands the PR by itself. If `gh pr view <number> --json state` still shows `OPEN` once it is current and every check has passed, merge it yourself:

```sh
gh pr merge <number> --squash --match-head-commit "$(git rev-parse HEAD)"
```

Never use `--admin` and never change the ruleset to get a merge through.

### 8. Confirm and report

Run `gh pr view <number> --json state,mergeCommit` and confirm the state is `MERGED`. In T3 Code, call `unwatch_pull_request` on the PR.

In the final reply, give the PR URL and the merge commit.
