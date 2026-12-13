# Design — idle-gated context guard (0.3.0)

**Date:** 2026-12-13 · **Epic:** javapacr/pi-handoff #10 · **Stories:** W1 #11, W2 #12, W3 #13, W4 #14
**Status:** shipped in 0.3.0; live check in `scripts/live/guard.sh`.
**Needs:** pi-session-states W3 (`session-states:role`, `session-states:state`, `session-states:query`).

A manager or lead whose context passes a token threshold is told once, while idle, to hand off, keep its session state, and write a `## Next Task` that re-enters the state and WAITs. The new session never nudges into another handoff.

## Goals

- One idle-time nudge per session at high context; none mid-work or mid-handoff.
- No chained handoffs.
- The new session resumes in the same state and WAITs without re-dispatching work in flight.

## Gates (in order)

role manager/lead, mode `active` with a state, UI present → not already nudged → tokens known, baseline set, `tokens` reached, `growthMargin` grown → no staged `continue`, no running `/handoff`/`/continue`, no pending `/continue`, no compaction, not streaming → no open async subagent run or live background job → cooldown (a session within `cooldownTurns` assistant turns of its `handoff-origin` gets a notice, not a message).

## Decisions

- **D12 Config.** `handoff.contextGuard {enabled, tokens: 100000, growthMargin: 20000, cooldownTurns: 10}`; an invalid key falls back to its default.
- **D13 Delivery.** The nudge is an agent message (`triggerTurn`) plus a UI notice, sent only on `agent_settled`, after the `handoff-guard` entry is persisted.
- **D14 Role intake.** Role and state come from pi-session-states events plus a `session-states:query` at session start and the `session-states:role` entry on resume. No role emitted → guard off, with a `handoff-guard` status line naming the cause.
- **D15 Baseline.** The first context reading sets a baseline and never nudges; a reload and a completed compaction re-baseline.
- **D16 Once per session.** Any `handoff-guard` entry in any branch silences the guard. Limit: a fork into a new file before the nudge can nudge again.
- **D17 Idle sources.** Open async subagent runs and live background jobs of this session count; `watch-downstream` jobs and intercom waits do not. Foreground subagents are not tracked.
- **D18 Not mid-handoff.** A staged `continue` (older than the 3-minute pending-flag timeout stops counting), a running command, a pending `/continue` in the editor, compaction (stale after 5 minutes) and streaming each hold the nudge.
- **D19 Same state.** The message asks for `continue` without `nextState`, so W1 of epic #6 keeps the state, and a `## Next Task` that re-enters it and WAITs; the ledger/epic is the source of truth.
- **D20 Replay.** The kind-less `session-states:role` entry is skipped by the session-state carry replay and never counts as drift.
- **D21 Cooldown.** The cooldown writes a `handoff-guard` entry with outcome `cooldown` and one notice, so the once-per-session rule silences it for good (D23 in the W3 commit).
- **D22 Off conditions.** Nothing registers under `PI_SUBAGENT_CHILD` or with `enabled: false`.
- **D23 Queued turns.** The busy check sees only the agent's own state and queue; a turn another extension queues from its own `agent_settled` handler is not seen (documented limit).
- **D24 R4 verdict.** A README limit is needed. On handoff the old session shuts down, and an intercom reply still in flight is expired by the broker, not delivered to the new session (new session id, new name). README says so and tells the sender to re-send.
- **D25 Version.** `package.json` `0.2.0` → `0.3.0`; epic #6 W2 #8 was merged first.
- **D26 Live check.** `scripts/live/guard.sh` drives pi-bolt with a lead session in a herdr pane (verify-extension method) and judges A1–A4 from the session JSONL; exit 0 PASS, 1 FAIL, 2 prerequisite, 3 N/A, 69 not in a herdr pane. Launch state `lead` (the role file's `main-checkout` check is satisfied by the throwaway `git init -b main` project). `ASSERT_ONLY=<run dir>` re-checks A1–A4 offline. Driver aborts that stop the run before the new session can be judged report `FAIL A4` and leave the pane open; a setup failure removes the run dir.
- **D27 Script modes.** All `scripts/*.sh` are executable (mode in git).
- **D28 State under test.** A live lead routes on its own before it goes idle (first live run: `lead` → `orchestrate-plan`), so the live check does not pin `<S>` to the launch state. `<S>` is the state the old session was in when the guard nudged — the `to` of the last `session-states:transition` before the `nudged` entry — and it must be a state of the lead role file. A1–A4 require that same `<S>` throughout, which is the property under test: the handoff keeps the state the session was idle in.
- **D29 Exit read.** pi's exit is read from `herdr pane process-info` (foreground process back to the shell) and the status from `$RUN/pi-exit`, not from a screen sentinel: in the first live run the TUI redraw around the in-process `/continue` painted over the `PI-EXIT` line, so `/quit` looked like a hang.

## Live assertions

- A1 old file: one `custom` `handoff-guard` with `data.outcome` `nudged`, one `custom_message` `handoff-guard` naming `WAIT` and the state.
- A2 an assistant `continue` toolCall without `nextState` whose `document` has `## Next Task`, the state and `WAIT` (absent → N/A, model non-compliance).
- A3 exactly two session files; the new one has a `handoff-origin` message entry and a `session-states:transition` entry to the state.
- A4 the new file's first user message contains `Session state: kept <state>`, no `handoff-guard` message, and no `edit`/`write`/`bash`/`subagent`/`intercom`/`background_job` toolCall.
