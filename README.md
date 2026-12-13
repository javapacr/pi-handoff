# pi-handoff

Context handoff for the [pi coding agent](https://github.com/earendil-works/pi) — transfer session context to a new focused session using LLM-generated prompts. Gathers git state, session history, and active tasks, then generates a structured handoff prompt for the next session.

## Features

| Feature | Description |
| ------- | ----------- |
| `/handoff` command | Cold-session path, registered in every session. Snapshots the session, generates the handoff in a one-off LLM call on `handoff.provider`/`model`/`effort`, then **directly launches the new session** seeded with the filled template — no document file is created anywhere (no-doc rehaul, 2026-09-13). |
| Streaming progress loader | One continuous loader spans the whole flow with live phase lines: `Gathering context…` → `Waiting for pre-handoff hooks… (Xs)` (only when a listener registered a hook) → `Snapshotting context (N messages, X chars)…` → generation. Escape still cancels. |
| Model display & generation status | Shows which model generates the prompt — `Generating with provider/model (effort: …)` — plus a `fallback: …` line naming the model actually used when the configured one is unavailable, and a coarse `generating…` transition once the response lands (generation runs through pi's model runtime, which exposes no per-token stream). After saving, the notify reports `generated with <model-id> in Xs`. |
| Terminal multiplexer support | Auto-submits the handoff via **tmux** or **herdr** based on config — no manual Enter needed. |
| Herdr shared memory | When using herdr, stores pane/workspace/tab context to `$AGENT_DIR/.herdr-handoff-context.json` so other extensions can locate this session. |
| Lifecycle events | Emits `handoff_command_start`, `handoff_command_complete` and `handoff_tool_start` on the event bus; `/handoff` waits (capped at 120s) on promises listeners register via `waitUntil` — see [Lifecycle events](#lifecycle-events). |
| Failure fallback | If the handoff cannot launch (invalid `## Next Task`, session creation cancelled), the generated handoff text is copied to the clipboard and printed to stderr so nothing paid-for is lost. |
| Anchor repo support | When the workspace isn't a git repo itself but contains sub-directory git repos, gathers git state from each sub-repo individually. |
| No-doc handoff flow | Neither path writes a document file — the filled template is injected directly as the new session's first message (provenance line + optional session-state line + template; no canonical Phase Adherence is appended). The warm path's `continue` toolCall itself is the durable stash; the cold path launches straight from the executor. If a launch fails, the generated text is rescued to clipboard + stderr. |
| Sensitive info redaction | Instructs the LLM to redact API keys, passwords, tokens, and PII with `[REDACTED]` placeholders. |
| Template v3 | The handoff document (template v3) adds `## Role & Brief`, `## Session State`, `## Key Facts`, `## In-Flight` and `## Open Questions`; `## Context` carries verification state and rejected approaches; `## Git State` asks per repo for main checkout vs linked worktree, ahead/behind and open PR (the detached path usually drops these lines — it does not gather them); `## Suggested Skills` lists only skills the target state's checklist does not already load. Every new section is omitted when empty. |
| Detached `## Session State` block | A detached `/handoff` on a branch with `session-states:*` entries puts a `## Session State` block after the conversation in the generator's input: mode, current state, marks (id → evidence), transition path, the keep/route decision and the launch stamp — rendered from the one plan the launch also uses. Drifted entries yield a block with no replayed values. Limit: the block has no open checklist item text, because that needs the state config, which pi-handoff does not load; the new session's system prompt shows the full checklist. |
| Document-file tracking | The handoff template's `## Document Files` section lists document files (`.md`/`.txt`/`.rst`/`.adoc`) created or edited in the session — union of git status (`--untracked-files=all`, catches subagent and manual edits) and the session's write/edit calls, with `in-session`/`git-only` provenance. Code files stay out: git context already carries working-tree state. |
| Previous-session linkage | Every handoff carries a machine-computed provenance line (`<!-- pi-handoff v3 \| session: … \| saved: … -->`) and the new session receives a hidden `handoff-origin` entry recording the parent session JSONL path, profile, and the full document — so the next session can consult the original transcript when the doc alone is not enough. The `↩ Continued from previous session` notify surfaces the linkage at session start. |
| Skip-list for no-value tool calls | `handoff.skipTools` stubs selected tool calls (default: MemPalace diary writes + reconnect, Jira assign/update) out of the serialized conversation before generation — post-hoc memory re-encodings and mutation receipts add noise, not context. Keep-side calls (memory recall, Jira reads) pass through verbatim. |
| Artifact deduplication | References specs, plans, ADRs, and issues by path/URL instead of duplicating their content. |
| Suggested skills | Includes a section recommending skills the new session should invoke based on work context — only skills the next session's state checklist does not already load. |
| Phase adherence removed | No canonical `## Phase Adherence` is appended; a legacy trailing `## Phase Adherence` section in a document is stripped. |
| Event hooks | Automatically injects handoff context when sessions end or context limits are approached. |

## Architecture

```text
index.ts                          Entry point — unified registration of all three surfaces
├── skills/
│   └── pi-handoff/               Shipped skill — primary agent instructions
├── tools/
│   └── continue.ts               continue tool — takes the filled template inline, stages bare /continue
├── commands/
│   ├── handoff.ts                /handoff command — cold-session generation path
│   └── continue.ts               /continue command — the shared continuation tail
├── application/
│   ├── context-gatherer.ts       Collects git state, session history, tasks
│   ├── prompt-generator.ts       Builds system/user prompts, resolves model
│   ├── handoff-executor.ts       Orchestrates the /handoff cold-session flow
│   └── session-creator.ts        New-session creation (owned by the /continue command)
├── domain/
│   ├── types.ts                  Core types (HandoffSettings, GitContext, etc.)
│   ├── handoff-prompt.ts         Continuation prompt composer, Next Task validation
│   ├── handoff-template.ts       Versioned output template (skill + /handoff)
│   ├── document-files.ts         Document-file policy (allowlist + denylist)
│   └── provenance.ts             Provenance-header stamp helper
├── infrastructure/
│   ├── event-registration.ts     Hooks into pi lifecycle events
│   ├── event-channels.ts         Lifecycle event channel names + emit helpers
│   ├── terminal-strategy.ts      Abstracts tmux/herdr multiplexer selection
│   ├── tmux-client.ts            Tmux session management
│   ├── herdr-client.ts           Herdr session management + shared memory
│   ├── session-adapter.ts        Session file discovery and parsing
│   ├── llm-client.ts             LLM generation adapter (via ModelRegistry)
│   ├── git-client.ts             Git state extraction
│   ├── document-files.ts         Document-file extractor (git status ∪ tool log)
│   ├── tool-skip.ts              handoff.skipTools pre-serialization stub filter
│   └── config-repository.ts      Settings file loading + agent-dir resolution
└── ui/
    └── handoff-loader.ts         Custom TUI loader during generation
```

Design docs: [docs/design/](design/) — e.g. the 2026-09-13 [template-unification design](design/2026-09-13-template-unification.md) (versioned handoff template, document-file tracking, `/continue` linkage, `handoff.skipTools`) resolving the three open backlog items of that date.

## Install

### As a pi extension (local path)

Add to your pi profile's `package.json`:

```json
{
  "pi": {
    "extensions": [
      "./path/to/pi-handoff"
    ]
  }
}
```

### As an npm package (when published)

```json
{
  "pi": {
    "extensions": [
      "npm:pi-handoff"
    ]
  }
}
```

## Usage

```text
/handoff [--keep-state|--route] [goal]
/handoff                      Hand off to a new session via a one-off LLM call that directly launches the successor (keeps the session state)
/handoff fix the auth bug     Generate the handoff with a specific goal for the next session (routes through classify)
/handoff --keep-state <goal>  Goal, but keep the session state
/handoff --route              No goal, but route through classify
```

Both entry points are always available, and both end in the same tail: the new session is seeded **directly** with the filled template — provenance line + document as the first message, with a `Session state: …` line under the provenance line when the old session ran under pi-session-states; no canonical Phase Adherence is appended. No document file is ever created.

- **Cold session — `/handoff [goal]`**: snapshots the conversation and generates the document in a **one-off LLM call** on `handoff.provider`/`model`/`effort`, then directly launches the new session. If `## Next Task` is missing or the launch fails, the generated text is rescued to clipboard + stderr.
- **Warm/active session — just ask for a handoff in natural language**: the agent follows the shipped `pi-handoff` skill — it fills the document template and calls the `continue` tool with the full text inline; the tool validates, strips the trailing Phase Adherence section, stages bare `/continue`, and the existing herdr/tmux auto-submit fires it on turn end (no manual Enter needed). The `/continue` command recovers the newest `continue(document)` toolCall from the session branch — restart-safe, and also the manual recovery path (type `/continue`).

Press Enter (or let herdr/tmux auto-submit) and the `/continue` command launches the new session.

### Progress phases

While the handoff runs, a single loader shows each phase as it happens — no more silent waits:

```text
Gathering context…
Waiting for pre-handoff hooks… (3s)          ← only when a listener registered a hook; ticks every second
Snapshotting context (42 messages, 18.4k chars)…
Generating handoff prompt · context: 18.4k
Generating with deepseek/deepseek-v4-flash (effort: low)
Generating with deepseek/deepseek-v4-flash · generating…
```

The generation model (and effort level) is always shown before generation starts; if the configured handoff model is unavailable, a `fallback: <model-id>` line names the model actually used. Press Escape at any point to cancel (`prompt: null`, no session created).

## Configuration

Add an optional `handoff` block to your pi profile's `settings.json` (under `$AGENT_DIR` — `PI_CODING_AGENT_DIR`, default `~/.pi/agent`):

```json
{
  "handoff": {
    "provider": "amazon-bedrock",
    "model": "global.anthropic.claude-haiku-4-5-20251001-v1:0",
    "effort": "low",
    "terminal": "herdr"
  }
}
```

| Option | Type | Default | Description |
| ------ | ---- | ------- | ----------- |
| `type` | `"detached"` \| `"in-session"` | — | **Deprecated — parsed for backward compatibility and IGNORED.** The unified flow registers every surface in every session, so this key has no effect; safe to delete. |
| `provider` | `string` | — | Provider id for the `/handoff` generation model (e.g. `"deepseek"`, `"amazon-bedrock"`). |
| `model` | `string` | — | Model id used by `/handoff`. Bare id when `provider` is set, or `provider/model` reference. |
| `effort` | `string` | — | Thinking level for `/handoff` generation (`"low"`, `"medium"`, `"high"`). Maps natively on Bedrock and OpenAI-compatible providers (zai/deepseek/openai); **unmapped on direct-Anthropic models** — see [docs/backlog/effort-anthropic-direct.md](docs/backlog/effort-anthropic-direct.md). |
| `skipTools` | `string[]` | mempalace diary + reconnect, Jira assign/update | Glob patterns (`*` = zero-or-more chars) for tool calls to **stub out** of the serialized conversation before generation — post-hoc re-encodings and mutation receipts, not context. Matched against tool-call and tool-result names; a user list **replaces** the defaults; `[]` disables; malformed values are ignored with a warning. Note: repo discovery reads the filtered text, so patterns matching path-carrying tools narrow git-repo discovery accordingly. |
| `terminal` | `"tmux"` \| `"herdr"` | auto-detect | Which terminal multiplexer to use for auto-submit. When omitted, auto-detects from environment. |
| `contextGuard.enabled` | `boolean` | `true` | Turns the [context guard](#context-guard) on or off. |
| `contextGuard.tokens` | `number` (> 0) | `100000` | Context size (tokens) at which the guard may nudge. |
| `contextGuard.growthMargin` | `number` (≥ 0) | `20000` | Tokens the context must grow past its first measurement in the session before a nudge. |
| `contextGuard.cooldownTurns` | `number` (≥ 0) | `10` | A handed-off session that would nudge within this many assistant turns of its `handoff-origin` gets a notice instead of a nudge. |

All `handoff` settings are read once at extension startup — changing any of them requires a session restart.

### Terminal modes

- **`"tmux"`** (default): Uses `tmux send-keys` to auto-submit the staged `/continue` command after the warm-path handoff tool succeeds (the cold path launches directly and never stages).
- **`"herdr"`**: Uses `herdr pane send-keys` for the same auto-submit flow. Additionally stores the Herdr pane context (workspace, tab, pane ids) to `$AGENT_DIR/.herdr-handoff-context.json` so other extensions can locate this session's Herdr pane.

### The unified flow (two entry points, one tail)

Both entry points produce the same result — a new session whose first message **is** the filled handoff template (preceded by a machine-computed provenance line and, under pi-session-states, a session-state line; no canonical Phase Adherence is appended). Nothing is written to disk.

```
$AGENT_DIR/data/pi-handoff/handoff-<timestamp>.md
```

(`$AGENT_DIR` is `PI_CODING_AGENT_DIR`, default `~/.pi/agent`; the file name uses an ISO-8601 timestamp with colons/dots as dashes so `/continue`'s newest-doc lookup stays correct.)

- **Cold session: `/handoff [goal]`** — snapshots the conversation and generates the document in a **one-off LLM call** on `handoff.provider`/`model`/`effort`, so a cold prefix never costs a premium-model turn, then **directly launches** the successor session (the command context is the only holder of session-creation authority). If `## Next Task` is missing or the launch fails/cancels, the generated text is rescued to clipboard + stderr.
- **Warm/active session: just ask for a handoff** — the agent follows the shipped **pi-handoff skill**, the primary instruction source (flow, document contract, exact output template, `continue` usage). It fills the template — the session's own model already has the history in its prompt cache — then calls the **`continue`** tool with `{"document": …}` (the full text inline; the toolCall itself is the durable stash in the session JSONL). The tool validates (a non-empty `## Next Task`; on failure it reports what to repair and the agent fixes the text — a self-healing loop), strips a legacy trailing Phase Adherence section, computes the provenance line, and stages bare `/continue` (an optional `nextState` argument rides the same toolCall and decides keep vs route); herdr/tmux auto-submit once the agent run settles (`agent_settled`, not `agent_end`) and the new session starts with the document inline.

The `/handoff` executor launches the new session itself (direct `createHandoffSession`); the warm path's `continue` tool cannot (session creation is command-context-only in pi) — that is why it stages `/continue`, which owns the launch on that path. The hidden `handoff-origin` entry (leaf label, parent session, profile, full document) is written by the shared `createHandoffSession` for both paths.

Notes:

- `handoff.type` is deprecated: parsed for backward compatibility, ignored. All three surfaces (`/handoff`, `/continue`, `continue`) register in every session.
- `/continue` is general-purpose: an existing file path seeds it as read-first handoff context; ANY OTHER TEXT is sent to a new session as-is (no handoff machinery); no argument uses the newest `handoff-*.md` (manual recovery when auto-submit missed).
- The handoff document is NOT pre-loaded into the new session (docs can be large) — the new session's single visible first message carries the provenance line, the optional session-state line and the document itself; no canonical Phase Adherence is appended, and a legacy trailing `## Phase Adherence` in a document is stripped.

### Session state: keep or route

When the old session runs under [pi-session-states](https://github.com/javapacr/pi-session-states), a handoff either **keeps** its session state or **routes** through classify:

| Launch | Result |
| --- | --- |
| `/handoff` (no goal) | keep: the new session resumes in the same state with its done marks and evidence |
| `/handoff <goal>` | route: nothing is seeded; the document's `## Next Task` names the target state |
| `/handoff --keep-state <goal>` | keep |
| `/handoff --route` | route (next task inferred as for a no-goal handoff) |
| `continue` tool, `nextState` absent or equal to the current state | keep |
| `continue` tool, `nextState` naming another state | route |
| `/continue <text>` | nothing seeded, no state line |

Only leading exact `--keep-state` / `--route` tokens are flags; everything after them is the goal. Passing both refuses the launch. `nextState` is not checked against any state list (pi-handoff loads no state config). Nudge, window and dormant history never carries; an `off` session hands off as `off`; `dormant`/`unset` sessions seed nothing; entries pi-handoff cannot recognize are not carried at all.

The first message's second line states what was seeded: `Session state: kept build (2 marks carried)`, `kept off`, `not carried — route`, `not carried — route to <state>`, `not carried — dormant`, `not carried — unset` or `not carried — unrecognized schema`. It reports what pi-handoff seeded, not what took effect. Design note: [docs/design/2026-11-16-handoff-session-state-carry.md](docs/design/2026-11-16-handoff-session-state-carry.md).

### Context guard

A manager or lead whose context passes `handoff.contextGuard.tokens` is told once, while idle, to hand off and keep its current state. The nudge is an agent message (it starts a turn) plus a UI notice; it is delivered only when the agent run settles (`agent_settled`). It asks the agent to load the pi-handoff skill, call `continue` without `nextState`, and make `## Next Task` one given line, copied verbatim: re-enter the same state and WAIT, re-dispatch nothing already in flight, make no tool calls except reading files until the user or an intercom message gives new work, and answer a session-states reminder by saying it is waiting.

Settings: `enabled`, `tokens`, `growthMargin` and `cooldownTurns` (table above; `cooldownTurns` defaults to 10). An invalid value falls back to its default.

The guard nudges only when all of these hold:

- **Role.** The role must be manager or lead, the session-states mode `active` with a state name, and the session interactive (`ctx.hasUI`). The role comes from [pi-session-states](https://github.com/javapacr/pi-session-states): its `session-states:role` / `session-states:state` events, a `session-states:query` at session start, and the `session-states:role` entry on resume. With no role emitted the guard stays off. When a manager or lead has the guard off, the `handoff-guard` status line names the cause: `guard off — role lead, mode dormant` (or `mode unknown` before any mode is known), `guard off — role lead, mode active, no state` (active but no state name), or `guard off — role lead, no UI` (no interactive UI); other roles and no role show nothing. It registers nothing under `PI_SUBAGENT_CHILD` or with `enabled: false`.
- **Not mid-handoff.** No nudge while continue is staged (the `continue` tool staged `/continue`; a stage older than 3 minutes stops counting), a `/handoff` or `/continue` command runs, the editor holds a pending `/continue`, compaction is running (a compaction with no completion event stops counting after 5 minutes), or the agent is streaming or has queued messages.
- **Growth.** The first context reading of a session sets a baseline and never nudges; the context must reach `tokens` and at least baseline + `growthMargin`. A session that starts near the threshold therefore waits for growth. A reloaded session re-baselines, and so does a completed compaction (the next reading becomes the new baseline), so a large resumed session that compacts can still nudge once it grows again.
- **Once per session.** After a nudge the guard writes a `handoff-guard` entry. Every session entry is checked, not just the current branch, so reload, resume and branching to a point before the nudge stay silent. Limit: a fork into a new session file before the nudge can nudge again, because the new file does not hold the entry.
- **Cooldown.** A session launched by a handoff (it holds a `handoff-origin` entry) that would nudge within `cooldownTurns` assistant turns of that entry gets one UI notice instead — "Context is high, but this session was just handed off — no handoff suggested." — plus a `handoff-guard` entry, and no agent message, so handoffs never chain. Turns are counted from the branch's entries, so a reload keeps the count. A session that got the cooldown notice is never nudged again.
- **Idle.** Idle means no open async subagent run and no live background job of this session. Jobs whose command contains `watch-downstream`, and the in-process watcher, do not count. Intercom waits count as idle. Limits: reload resets the run count; foreground subagents are not tracked. A run that never reports completion holds the guard until reload.
- **Limit: queued turns.** The busy check sees only the agent's own state and queue. A turn another extension queues from its own `agent_settled` handler is not seen, so the nudge can follow it.
- **Limit: in-flight intercom reply.** On handoff the old session shuts down. An intercom reply still in flight at that moment is expired by the broker and not delivered to the new session (it has a new session id and name). The new session does not receive it: tell the sender to re-send. The `## Next Task` already says the ledger is the source of truth, so the agent re-reads it instead of waiting on a lost reply.

### Lifecycle events

The extension emits three events on the pi event bus. Other extensions can listen:

| Channel | When | Payload |
| ------- | ---- | ------- |
| `handoff_command_start` | `/handoff` passed its has-conversation gate (before the loader) or bare `/continue` recovered a document | `{ goal, quickMode, trigger, waitUntil?, timestamp }` |
| `handoff_command_complete` | Either command finished with success, cancel or error | `{ goal, quickMode, trigger, sessionTitle?, error?, timestamp }` |
| `handoff_tool_start` | The `continue` tool staged `/continue`, emitted right after `tui_filled_handoff` | `{ goal: <session title>, command: "/continue", timestamp }` |

Every command payload carries `trigger`: `"handoff"` or `"continue"`. `quickMode` is legacy and mirrors `trigger === "continue"`; use `trigger`. `/continue <text>` emits `handoff_command_complete` without a `start`, and a failed has-conversation gate emits neither event.

`waitUntil` is optional: feature-detect it (`typeof payload.waitUntil === "function"`). It is absent on bare `/continue` and on older pi-handoff installs. To have `/handoff` wait for your work, call `waitUntil(promise)` synchronously in the handler, before the first `await` — registration closes when `emit` returns, and later calls are ignored. Resolve your promise when your own work is done, not on the first `agent_settled`.

`/handoff` awaits every registered promise (`Promise.allSettled`) before the snapshot, capped at 120s. Rejections are ignored, and Esc cancels during the wait. At the cap the handoff proceeds, and launching the new session aborts any agent turn a listener started, so slow work is lost: keep hooks short. On Esc the listener's work continues in the current session.

The payload carries a function, so it is not serializable: listeners run in-process only. `tui_filled_handoff` is pi-handoff-internal; listeners use `handoff_tool_start`. Example: pi-mempalace registers a `waitUntil` that writes its diary entry before the handoff snapshot is taken.

## Testing

`npm test` runs a behavioral smoke suite (339 checks). It stages the repo's TypeScript tree into a temp ESM context, stubs the `@earendil-works/*` runtime packages through node module hooks (repo devDep versions drift from pi's runtime aliases), loads the staged extension, and asserts: identical registration across settings shapes, the `/handoff` executor directly launching the successor (no save, no editor, no staging) with rescue-to-clipboard on every failure mode, registry-routed generation with `cacheRetention: "none"` and intact auth-by-construction, the continue tool's inline-document validate/repair loop + bare-`/continue` staging, branch-based bare-`/continue` recovery (newest-wins, restart-safe), the single-message continuation prompt (provenance + optional session-state line + document, no Phase Adherence appended), the session-state carry (golden fixture captured from upstream pi-session-states, keep/route decision table, stamp lines, drift fail-closed), lifecycle event pairing + the `↩ Continued` origin-entry notify, template/skill byte-sync, document-file extraction (git `--untracked-files=all` + tool-log union), the `handoff.skipTools` filter (matcher, defaults incl. `continue`, override/disable/malformed, clone-before-mutate), and the **zero-filesystem-writes invariant** across both flows (agent dir + repo + tmpdir snapshots).

`bash scripts/live/guard.sh` is the context guard's live check: run it from a herdr pane. It drives a real lead session in pi-bolt to the guard, through the handoff, into the resumed session, and judges the run from the session JSONL. Its last line names the result (exit 0 PASS, 1 FAIL, 2 prerequisite missing, 3 N/A, 69 not in a herdr pane); `FORCE=1` moves an existing run dir aside (`runs/` for a PASS, `failed/` otherwise) and reruns, and `ASSERT_ONLY=<run dir>` re-checks a kept run. Details in [`docs/design/2026-12-13-idle-context-guard.md`](docs/design/2026-12-13-idle-context-guard.md).

## License

MIT
