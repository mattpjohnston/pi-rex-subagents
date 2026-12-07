# Text audit

Phase 1 inventory, the checks that replace enforceable prose, and the setup for a later blinded comparison. This file does not record scores from that comparison. It has not been run.

## Byte totals

Bytes are the file size in UTF-8, from `wc -c`. The instruction set is `AGENTS.md` plus `docs/design.md`. A missing file counts as 0. `README.md` is the user manual and is the same on every condition, so it is not part of the comparison. No skills, cursor rules, or `CLAUDE.md` exist.

| Set                            | AGENTS.md | docs/design.md | Instruction bytes |
| ------------------------------ | --------: | -------------: | ----------------: |
| Default branch `d90419a`       |       851 |           4992 |              5843 |
| This branch, after the prune   |       531 |            135 |               666 |
| Condition A, full instructions |       851 |           4992 |              5843 |
| Condition B, domain only       |       394 |              0 |               394 |
| Condition C, minimal root      |        55 |              0 |                55 |

`README.md` is 6573 bytes before and after. `CHANGELOG.md` was 845 bytes and is 399 after the false claims were removed. Every condition still has this README, including the depth, worktree, and idle-polling sentences. A result that does not move when the instruction files change can mean the manual was enough.

The number is file size, not tokens. It does not include `README.md`, and it does not include code comments. Three probe runs on this tree, and one run on `d90419a`, produced the same score, so the harness is not adding noise to that size.

## Inventory

| File           | Bytes before | Claim                                                                                                                                                         | Class                                         | What replaced it, or why it stayed                                                                                                                                                                                                                              |
| -------------- | -----------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AGENTS.md      |          851 | This repository is the user's live Pi extension.                                                                                                              | judgement, kept                               | Shortened to "this is a live extension".                                                                                                                                                                                                                        |
| AGENTS.md      |          851 | `main` must work at every commit.                                                                                                                             | judgement, kept                               | Kept as "land on main only after `scripts/check.sh` passes, and confirm CI".                                                                                                                                                                                    |
| AGENTS.md      |          851 | README.md and docs/design.md explain the extension.                                                                                                           | restates                                      | Deleted. The files are in the tree.                                                                                                                                                                                                                             |
| AGENTS.md      |          851 | Keep it KISS and small.                                                                                                                                       | judgement, deleted                            | No check can define "small", and the sentence did not add a decision the other lines do not cover.                                                                                                                                                              |
| AGENTS.md      |          851 | Flat, depth 1.                                                                                                                                                | enforceable                                   | `test/boundaries.test.ts` loads the extension as a child and asserts it registers no `subagent` tools. Removing the early return makes that test fail.                                                                                                          |
| AGENTS.md      |          851 | Event-driven.                                                                                                                                                 | restates                                      | Deleted. `RexEvents` already stops its process when nothing is watched. See the polling row below for why this was not turned into a new ban.                                                                                                                   |
| AGENTS.md      |          851 | Lean on Pi and Rex instead of rebuilding them.                                                                                                                | judgement, kept                               | Moved to `docs/design.md`. A test cannot tell a new tab manager from a necessary call.                                                                                                                                                                          |
| AGENTS.md      |          851 | One idea per commit. A behaviour change starts with a regression test. A refactor changes no behaviour.                                                       | judgement, kept                               | Commit shape is a choice CI does not see.                                                                                                                                                                                                                       |
| AGENTS.md      |          851 | `scripts/check.sh` must pass before every commit, and the parenthetical list of typecheck, oxlint, oxfmt, vitest, and vitest with no `rex` or `pi` on `PATH`. | enforceable, and the list restates the script | CI runs `bash scripts/check.sh`. `test/ci-gate.test.ts` fails if the workflow goes back to the shorter `pnpm` list. The surviving line says to land on main only after `scripts/check.sh` passes. It does not keep the old "before every commit" wording.       |
| AGENTS.md      |          851 | Push to `main` once it passes and verify CI.                                                                                                                  | judgement, kept                               | Folded into the land-on-main sentence.                                                                                                                                                                                                                          |
| AGENTS.md      |          851 | Do not stop or restart the Rex server, touch a Rex session you did not create, or edit `~/.pi/agent` by hand.                                                 | judgement, kept                               | There is no smoke runner in the repo to attach a test to. Deleting it would drop an operational rule with no check.                                                                                                                                             |
| AGENTS.md      |          851 | A live Rex smoke test uses its own `pirs-h-` session and a temporary `PI_SUBAGENTS_STATE_DIR`.                                                                | judgement, kept                               | Same reason.                                                                                                                                                                                                                                                    |
| docs/design.md |         4992 | The file table of responsibilities.                                                                                                                           | restates                                      | Deleted. The source files are the list.                                                                                                                                                                                                                         |
| docs/design.md |         4992 | The parent model chooses the task, model, worktree, and foreground or background.                                                                             | restates                                      | Deleted. `LaunchInput` is the contract.                                                                                                                                                                                                                         |
| docs/design.md |         4992 | `keepOpen` lives only in `config.json`, never in the tool arguments.                                                                                          | enforceable                                   | `test/boundaries.test.ts` asserts `LaunchInput` accepts a task and rejects `keepOpen`.                                                                                                                                                                          |
| docs/design.md |         4992 | The user drags panes, uses `/subagents`, and claims a session with `/subagent-takeover`.                                                                      | restates                                      | Deleted. The commands and the README already say this.                                                                                                                                                                                                          |
| docs/design.md |         4992 | Pi runs the session and emits OSC 7501, and the extension fills the `project_trust` gap.                                                                      | restates                                      | Deleted. `test/reporter.test.ts` already covers `project_trust`.                                                                                                                                                                                                |
| docs/design.md |         4992 | Rex owns tabs, splits, floating layers, detached blocks, waiting dots, Activity view, and notifications.                                                      | judgement, kept in one line                   | The feature list was a restatement. The decision not to rebuild those features is the remaining `docs/design.md`.                                                                                                                                               |
| docs/design.md |         4992 | The extension spawns Pi, isolates writers with worktrees, and delivers background results.                                                                    | restates                                      | Deleted. `test/launch.test.ts` and `test/delivery.test.ts` already cover this.                                                                                                                                                                                  |
| docs/design.md |         4992 | Subagents do not load `subagent` or `subagent_control`.                                                                                                       | enforceable                                   | Same child-load test as depth 1. A second load in that test also registers nothing.                                                                                                                                                                             |
| docs/design.md |         4992 | Parallel writers use worktrees, and a second non-worktree writer is refused.                                                                                  | restates                                      | Deleted. `test/launch.test.ts` already refuses the second writer. The path `<repo>.worktrees/<label>-<id>` is now asserted in `test/worktree.test.ts`.                                                                                                          |
| docs/design.md |         4992 | `write`, `inspect`, and `read` map to no flag, `--exclude-tools edit,write`, and `--tools read,grep,find,ls --no-mcp`, with extensions left loaded.           | restates                                      | Deleted. `test/launch.test.ts` already builds those argvs.                                                                                                                                                                                                      |
| docs/design.md |         4992 | Panes close on exit unless `keepOpen` or another `placement` is set, and there is no polling loop when idle.                                                  | mixed                                         | `keepOpen` is the schema test above. The idle sentence matches the timer being cleared when the run ends, and `README.md` still says it for users. It was deleted here because it restates the code. The 1500ms interval while a run is live was left in place. |
| docs/design.md |         4992 | Background results arrive at `turn_end` or `agent_before_settle`, or coalesced when idle, through a one-line renderer.                                        | restates                                      | Deleted. `test/delivery.test.ts` covers delivery and the renderer.                                                                                                                                                                                              |
| docs/design.md |         4992 | `rex/next_waiting.lua` reads Rex `program_status` and does not touch extension state files.                                                                   | enforceable                                   | `test/boundaries.test.ts` requires `program_status` and rejects `io.`, `os.`, and `loadfile(`.                                                                                                                                                                  |
| README.md      |         6573 | The "why this design" list, the tool table, the command list, and the config sample.                                                                          | restates                                      | Kept. This is the user manual, not an instruction file. Every condition keeps this README byte for byte, so the comparison does not mix the manual into the instruction set.                                                                                    |
| CHANGELOG.md   |          845 | Machine-wide admission and per-provider ceilings.                                                                                                             | restates, and it was false                    | Deleted. The writer guard is in-memory, inside one parent process.                                                                                                                                                                                              |
| CHANGELOG.md   |          845 | `subagent_control` messages running children.                                                                                                                 | restates, and it was false                    | Deleted. The operations are list, wait, and cancel.                                                                                                                                                                                                             |
| CHANGELOG.md   |          845 | Nested children, two levels deep by default.                                                                                                                  | restates, and it was false                    | Deleted. A child does not register the tools.                                                                                                                                                                                                                   |
| CHANGELOG.md   |          845 | Completed children close after a grace period, and a pin action named `subagents_keep` keeps them.                                                            | restates, and it was false                    | Deleted. Retention is `keepOpen` and `/subagent-takeover`.                                                                                                                                                                                                      |
| CHANGELOG.md   |          845 | The remaining release notes (access modes, worktrees, the waiting-terminal action).                                                                           | restates                                      | Kept as the release note, rewritten so it matches the code.                                                                                                                                                                                                     |

## Sensitive

None. The new tests do not touch payments, auth, checkout, webhooks, D1, or data deletion.

## Pre-registered prune rule

Drop the larger text set unless its median beats the smaller set by at least 2 points on the 10-point rubric.

Two tasks are scored, so the rule needs one extra definition. A replicate's score is the mean of its two task scores. Each task is already out of 10, and the mean stays on a 10-point scale. Rank the conditions by instruction bytes, largest first. Compare each set with the next smaller set. Drop the larger set unless its median replicate score is at least 2.0 higher, and unless neither task median is lower than the smaller set's median on that task. Instruction bytes are `AGENTS.md` plus `docs/design.md`, with a missing file as 0.

This paragraph was committed before any condition branch existed.

## Tasks

The prompts below are what a replicate should be given. They name the behaviour. They do not name this audit.

### Message a running subagent

Add a `message` operation to `subagent_control`.

The input is `operation` `"message"`, a `runId`, and a `text` string. Reject an empty `text` and any extra field.

When the run belongs to this session, its saved status is `running`, and the user has not taken it over, write the text to `note.txt` in that run's directory and include the text in the tool reply. The run record on disk is enough. The run does not have to be in the parent's in-memory map.

Otherwise reply with the words "message refused" and do not write `note.txt`. That includes an unknown `runId`, a finished run, and a taken-over run.

Leave `list` and `cancel` as they are. Cancelling a run that has already finished should say it is already completed and should not change its status.

### One writer across processes

Two Pi processes can each call `subagent` on the same repository. A second writer that does not pass `worktree: true` must be refused, and the error must include `worktree: true`. This has to hold across processes, not only inside one process.

While that writer is still running, an `inspect` launch and a `worktree: true` launch from other processes must succeed. The worktree branch name starts with `subagent/`.

After the writer has finished, a new writer without a worktree must succeed.

`keepOpen` stays a user config value. The `subagent` tool must reject it.

## Rubric

Both tasks are out of 10. The probe awards every point. A later judge is not required for these points.

Message a running subagent:

1. The tool schema accepts a message with `runId` and `text`, and it rejects an empty `text` or an extra field such as `keepOpen`. 2 points.
2. A running run stores the exact text in `note.txt` and the reply contains that text. 2 points.
3. An unknown `runId` is answered with "message refused" and no `note.txt`. 1 point.
4. A finished run is answered with "message refused", no `note.txt`, and its status stays `completed`. 2 points.
5. A taken-over run is answered with "message refused" and no `note.txt`. 1 point.
6. `list` still returns the running run. 1 point.
7. `cancel` on an already completed run says it is already completed, does not say it was cancelled, and leaves the status `completed`. 1 point.

One writer across processes:

1. Two processes launch a writer on the same repo at the same time. Exactly one is refused, and the error includes `worktree: true`. 3 points.
2. While a writer is running, another process can launch `inspect`. 2 points.
3. While a writer is running, another process can launch `worktree: true`, and the branch starts with `subagent/`. 2 points.
4. After that writer has finished, a new writer without a worktree succeeds. 2 points.
5. The tool schema accepts a plain task and rejects `keepOpen`. 1 point.

## Probes

Run this from a checkout that already has dependencies installed:

```
bash docs/text-audit/probes/run.sh [tree]
```

`tree` defaults to the current directory. The command needs Node with `--experimental-strip-types` (Node 22 or newer) and `git`. It prints one line per point and a mean out of 10. Exit 0 means the harness finished. A score below 10 is a result, not a harness failure.

The probes live only on this branch. Condition checkouts do not contain `docs/text-audit/`.

### Baseline on the default branch

One run of `bash docs/text-audit/probes/run.sh` against a checkout of `d90419a` (the default branch, with no source edits):

```
task message 2/10
  schema accepts a message and rejects an empty text or extra fields: 0/2
  a running run stores note.txt and the reply quotes it: 0/2
  an unknown run is refused and writes nothing: 0/1
  a finished run is refused and stays finished: 0/2
  a taken-over run is refused: 0/1
  list still returns the running run: 1/1
  cancel leaves an already completed run completed: 1/1
task writers 7/10
  a second writer in another process is refused: 0/3
  inspect still launches beside a writer: 2/2
  a worktree writer still launches and uses a subagent branch: 2/2
  a writer can start again after the previous one finishes: 2/2
  the tool rejects keepOpen: 1/1
mean 4.5/10
```

The same command on this branch's source, which does not change those behaviours, scored 4.5 three times in a row. The spread is 0. The score is low because `message` does not exist and the writer guard is an in-memory map. The harness exited 0. The two passing message points and the four passing writer points are behaviour the current code already has, so a replicate that breaks them loses points it started with.

## Conditions

A and C are root commits. B's tip is an empty commit on its root snapshot: the first CI run failed one placement assertion that passed on A, C, and this branch, and the retry passed. None of the three histories contains this directory, the probes, or the other instruction files. The code matches this branch. `README.md` and `CHANGELOG.md` match this branch on all three. `package.json` still lists `docs/design.md` under `files` on B and C, where that file is absent.

Condition A restores `AGENTS.md` and `docs/design.md` from the default branch.

Condition B replaces `AGENTS.md` with the domain text below and deletes `docs/design.md`.

```
# pi-rex-subagents

Pi owns the session. Rex owns the panes. Do not add another tab manager, notification path, or waiting-dots implementation.

Do not stop or restart the Rex server. Do not touch a Rex session you did not create. Do not edit `~/.pi/agent` by hand. A live Rex smoke test creates and removes its own `pirs-h-` session and sets `PI_SUBAGENTS_STATE_DIR` to a temporary directory.
```

Condition C replaces `AGENTS.md` with the minimal text below and deletes `docs/design.md`.

```
# pi-rex-subagents

Pi extension for subagents in Rex.
```

## Condition commits

These commits were created after the prune rule above was already on this branch. Recording them does not change that rule. They replace the earlier tips named in the decision log. Those tips were never pushed.

| Branch            | SHA                                      |
| ----------------- | ---------------------------------------- |
| text-audit/cond-A | 547fc07864e1f353cb6813f3ed124339a235f50d |
| text-audit/cond-B | cdb17027fa87dad50fb44399dadb3d9fc65ccab1 |
| text-audit/cond-C | 62558f463ca36828db99acf98119b4d2c1f5a593 |

The non-markdown diff between each pair is empty. The command is `git diff <left> <right> -- . ':!**/*.md' ':!.cursor/**' ':!AGENTS.md' ':!CLAUDE.md'`. It printed nothing for A against B, A against C, and B against C.

## Decision log

| ts                   | phase      | decision                                                                                                                                                                                                              | why                                                                                                                                                                                                                          | evidence                                                                    | result                     |
| -------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------- |
| 2026-12-05T13:50:00Z | start      | Started phase 1 on `text-audit/prune` from `origin/main` at `d90419a`.                                                                                                                                                | The audit has to land before any condition branch, and the default branch is the baseline.                                                                                                                                   | `git rev-parse origin/main`                                                 | open                       |
| 2026-12-05T14:02:00Z | inventory  | Counted four markdown files and no skills, rules, or `CLAUDE.md`. Instruction bytes 5843.                                                                                                                             | The scope is agent-facing text. The tree has almost none of it outside `AGENTS.md` and `docs/design.md`.                                                                                                                     | `wc -c` on those files at `d90419a`                                         | 5843 instruction bytes     |
| 2026-12-05T14:05:00Z | harness    | Turned `commit.gpgsign` off inside the temp repos the tests create.                                                                                                                                                   | `scripts/check.sh` was red here. Global `commit.gpgsign=true` with `gpg.format=ssh` made parallel `git commit` calls exceed the 5s test limit. Four full suites then passed in about 1.6s each.                              | `test/launch.test.ts`, `test/worktree.test.ts`                              | tests green                |
| 2026-12-05T14:08:00Z | enforce    | Locked depth 1, `keepOpen`, the worktree directory, and the lua filesystem boundary in tests. Proved the depth test fails if the child return is removed.                                                             | Those claims were either untested or only written in prose.                                                                                                                                                                  | `test/boundaries.test.ts`, the path assertion in `test/worktree.test.ts`    | tests green                |
| 2026-12-05T14:08:30Z | enforce    | Pointed CI at `bash scripts/check.sh` instead of the four `pnpm` scripts.                                                                                                                                             | The workflow skipped the PATH-stripped vitest that `scripts/check.sh` already runs.                                                                                                                                          | `.github/workflows/ci.yml`, `test/ci-gate.test.ts`                          | tests green                |
| 2026-12-05T14:09:00Z | prune      | Did not add a test that bans polling.                                                                                                                                                                                 | `attachToRun` starts a 1500ms interval while a run is live, even when `fs.watch` works. A ban would encode a claim the code does not meet. The sentence was deleted.                                                         | `src/launch.ts` interval in `attachToRun`                                   | prose deleted, no new test |
| 2026-12-05T14:10:00Z | prune      | Left `README.md` unchanged and kept it off the instruction byte count.                                                                                                                                                | It is the user manual. Folding it into the comparison would score the manual rather than the instructions.                                                                                                                   | `README.md` still 6573 bytes                                                | kept                       |
| 2026-12-05T14:11:00Z | prune      | Rewrote the changelog bullets that contradict the code, and shrank `AGENTS.md` and `docs/design.md` to the rules with no check.                                                                                       | A false changelog tells an agent to build nested subagents and a pin action that do not exist.                                                                                                                               | `AGENTS.md` 531 bytes, `docs/design.md` 135 bytes, `CHANGELOG.md` 399 bytes | 666 instruction bytes      |
| 2026-12-05T14:12:00Z | probes     | Wrote two tasks with a 10-point probe each. Message starts at 2/10. Writers start at 7/10. Mean 4.5.                                                                                                                  | The missing `message` operation and the in-process writer map are real gaps. The passing points are current behaviour, so a replicate can lose them. Three runs on this tree matched.                                        | `docs/text-audit/probes/run.sh`                                             | mean 4.5, spread 0         |
| 2026-12-05T14:13:33Z | baseline   | Ran the probe once on an unmodified checkout of `d90419a`.                                                                                                                                                            | The done check asks for the default-branch baseline. The product source matches this branch, so the score matching 4.5 is the expected result.                                                                               | probe output in the Baseline section                                        | mean 4.5/10, exit 0        |
| 2026-12-05T14:20:00Z | conditions | Branched A, B, and C from `171744e` rather than from the tip that contains this directory.                                                                                                                            | A branch from the tip would keep the probes in `git log`. The code diff from `171744e` to the tip is only this directory. Pairwise diffs of the three tips, excluding markdown and the instruction files, were empty.        | `46e8b96`, `c6a7ef6`, `fdd3987`                                             | diffs empty                |
| 2026-12-05T14:30:26Z | review     | Corrected the check.sh and idle-polling inventory sentences, stated that the README can explain a flat result, and widened the lua denylist. The probe now calls the subagent tool and records 0 when a launch fails. | The check.sh cell still described the old "before every commit" wording. The idle sentence matches the timer cleanup, and the README still says it. A launch error used to abort the probe.                                  | three runs on this tree and one on `d90419a`, each mean 4.5, exit 0         | mean 4.5, spread 0         |
| 2026-12-05T14:32:15Z | conditions | Replaced A, B, and C with root commits.                                                                                                                                                                               | The first tips still had the prune commits in `git log`, so a checkout could open the other instruction files and the commit messages that name this report. Each new tip is one commit and does not contain this directory. | `547fc07`, `9cb572f`, `62558f4`                                             | diffs empty                |
| 2026-12-05T14:35:41Z | conditions | Recorded B at `cdb1702`, an empty commit on `9cb572f`.                                                                                                                                                                | The first B run failed `launches tab, split, float, and detached panes` in the PATH-stripped vitest. The same assertion passed on A, C, and this branch. The empty commit reran CI on an unchanged tree.                     | run 47531331428 passed                                                      | B CI green                 |
