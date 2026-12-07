---

name: claim-issue
description: Check and claim GitHub issues so agents and people working on this repo don't duplicate work. Use at the start of every task that changes files here, without being asked, before writing code; skip it only for read-only work (questions, investigations, reviews). Lists what is in progress and up for grabs, stops on overlap, claims or files a short issue, and releases it if the work is dropped.
---

# Claim an issue

Several agents and people work on this repository at once. GitHub issues are the shared list of work: what is claimed, what is free, what is done. Every task that changes files has exactly one open issue, claimed by whoever is doing it.

## Labels

| Label         | Meaning                                               |
| ------------- | ----------------------------------------------------- |
| `in-progress` | Claimed. Someone is working on it; don't touch it.    |
| `ready`       | Up for grabs. Nobody is working on it.                |
| `handoff`     | Added to `ready` when a WIP branch exists to pick up. |

Closed means done. The merged PR closes the issue through `Closes #N`.

Everyone shares one GitHub account, so assignees say nothing. The claim comment (`Claimed: branch <branch>`) says who has the work.

## Steps

### 1. Look before you start

```sh
gh issue list --state open --label in-progress
gh issue list --state open --label ready
gh issue list --state open --search "<two or three keywords from the task>"
gh pr list --state open
```

Compare each result with the task by its title, and read the issue when the title is unclear.

- **The task overlaps an `in-progress` issue or an open PR:** stop. Tell the user which issue or PR it is and ask how to proceed. Don't start parallel work on it.
- **The task matches a `ready` issue:** claim that issue (step 2). If it is labelled `handoff`, start from the WIP branch named in its comments.
- **No match:** file a new issue (step 2).

### 2. Claim it

Claim an existing issue:

```sh
gh issue edit <N> --add-label in-progress --remove-label ready --remove-label handoff
gh issue comment <N> --body "Claimed: branch \`$(git branch --show-current)\`"
```

Or file and claim a new one:

```sh
gh issue create --label in-progress --title "<what to do, imperative>" --body "<one line: what and why>
Done when: <one line: how to tell it's finished>"
gh issue comment <N> --body "Claimed: branch \`$(git branch --show-current)\`"
```

Keep new issues this short: a title that says what to do, and a body of one or two lines. Add an area label (`server`, `web`, `audio`, `bug`) if one fits. The repository is public: keep machine names, hostnames, local paths and secrets out of issues.

Then check that nobody claimed it at the same moment: `gh issue view <N> --comments`. If another `Claimed:` comment came before yours, with no `Released:` after it, the other claim wins. Comment `Released: claimed by someone else first.` (leave the label; it belongs to them now), then tell the user.

In T3 Code, link the issue to the thread with `link_issue`.

### 3. While you work

- If you find work you won't do now (a bug, a follow-up), file it as a short `ready` issue instead of growing the task.
- If the task's scope changes, edit the issue's title and body to match.

### 4. Finish

Put `Closes #<N>` in the PR body; the [ship-pr](../ship-pr/SKILL.md) skill does this. The merge closes the issue. Nothing else to do.

### 5. If you stop without finishing

Push the WIP branch if it has anything worth keeping, then release the issue:

```sh
gh issue edit <N> --remove-label in-progress --add-label ready   # also --add-label handoff if a WIP branch is pushed
gh issue comment <N> --body "Released: <where it got to, what's left>. WIP on \`<branch>\`."
```

If the work turned out not to be needed, close the issue with a one-line comment saying why.

## Stale claims

An `in-progress` issue is stale when it has had no activity for 24 hours, its branch has no commits in that time, and there is no open PR for it. You may take it over: comment `Taking over: stale since <date>. Claimed: branch <your branch>`, then work as in step 2. If you are unsure whether it is stale, ask the user.
