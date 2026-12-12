---
name: pi-handoff
description: Hand off the current session's context to a new focused session. Use when the user asks for a handoff or wants to continue work in a fresh session.
---

# pi-handoff — session handoff flow

You are handing this session's context to a NEW focused session. There is no
handoff document file: you fill the template in memory and pass it to the
`continue` tool inline. The tool stages `/continue`, and the new session's
first message IS your filled document — the machine-stamped provenance line
(and, under pi-session-states, one machine-written session-state line)
prepended by the extension.

## Which entry point?

- **Warm/active session (this one)** — follow the flow below: fill the
  template yourself and call the `continue` tool. The session's history is
  already in the model's prompt cache, so generating the document here is the
  cheap path.
- **Cold session, or a context that has grown very long** — do NOT fill the
  template yourself. Tell the user to run `/handoff [goal]`: that path
  snapshots the session and generates the document in a one-off detached LLM
  call on the configured `handoff.provider`/`model`/`effort`. A fresh
  premium-model turn over a cold prefix is expensive there; the detached call
  is not.

## The flow (warm/active session — via the `continue` tool)

When the user asks for a handoff (or you propose one and they agree):

1. **Fill the template.** Compose the complete document in memory, following
   the document contract below. Nothing is written to disk — no file, no
   directory, no path. The `## Document Files` section is self-computed (see
   below).
2. **Call the `continue` tool** with
   `{"document": "<the filled template, first section through ## Next Task>"}`
   (plus `nextState` when the next task is in a different session state, see
   below) — the full text inline as one string. It validates the document and stages
   `/continue`. If it
   reports the document is invalid (missing or empty `## Next Task`), fix the
   document text and call it again with the full corrected document — the
   repair loop.
3. **Stop** — after `continue` succeeds, no further tool calls; keep any
   reply to one short line. The new session launches when your turn ends
   (auto-submit under herdr/tmux) or when the user presses Enter.

Note: this session may itself have been started from a previous handoff. That
does not change anything — the new handoff covers the whole conversation,
including that context.

## Document contract

Use EXACTLY this output format — omit any section that has no content. Your
document ENDS at `## Next Task`:

```markdown
## Role & Brief
[Who you were in this session (role, agent or persona) and the brief you worked to — standing instructions, constraints, definition of done. 2-5 terse bullets. Omit the section when there was no distinct role or brief.]

## Session State
[Mode (active | off | dormant | unset), current state, done checklist marks as `- <id> — <evidence>`, the transition path (e.g. classify → plan → build), and whether this handoff keeps the state or routes — with the tentative next state when it routes. Omit the section when session states are not in use.]

## Context
[What was done, key decisions, approaches — 3-8 bullet points. Reference specs, plans, ADRs, issues by path/URL instead of duplicating. Include verification state (what was tested or checked, with the result) and approaches tried and rejected, each with why.]

## Key Facts
[Facts the next session must not rediscover — exact identifiers, paths, versions, commands, numbers, constraints learned the hard way. Terse bullets. Omit the section when there are none.]

## Git State

### repo-name (/path/to/repo)
Checkout: <main checkout | linked worktree of /path/to/main/checkout>
Branch: <branch> (<ahead N, behind M vs upstream | no upstream>)
PR: <#number URL (state) | none>
Recent changes:
- path/to/file — what changed

Recent commits:
- abc1234 message

[Per repo, write only what this session shows — drop a line you do not know.]

## Document Files
[One `- <path> — <in-session|git-only> — <optional one-line what-it-is>` line per document file created or edited this session — omit the section when there are none. The annotation is optional for git-only rows.]

## In-Flight
[Work started but not finished — half-applied edits, running processes or background jobs, pending reviews, uncommitted experiments — each with how to resume or clean it up. Omit the section when there is none.]

## Active Tasks
- [ ] pending task
- [x] completed task

## Open Questions
[Unresolved questions and pending decisions, each with who decides and the default being assumed. Omit the section when there are none.]

## Suggested Skills
Invoke on start: skill-a, skill-b
[List only skills the next session's state checklist does not already load.]

## Working Directory
/path/to/project

## Next Task
[Clear, actionable statement of the goal for this new session]
```

This block mirrors `HANDOFF_OUTPUT_TEMPLATE` in
`domain/handoff-template.ts`; a smoke check enforces byte-equality between
this fenced block and that constant — never edit one without the other. The
detached `/handoff` system prompt embeds the same constant.

### New sections (template v3)

Every new section is omitted when empty; keep bullets terse.

- `## Role & Brief` — who you were (role, agent or persona) and the brief you
  worked to: standing instructions, constraints, definition of done.
- `## Session State` — copy it from the session-state section of your system
  prompt: mode, current state, done marks as `- <id> — <evidence>`, the
  transition path, and whether this handoff keeps the state or routes (with
  the tentative next state). Omit it when session states are not in use.
- `## Context` — also state the verification state (what was tested or
  checked, with the result) and approaches tried and rejected, each with why.
- `## Key Facts` — exact identifiers, paths, versions, commands, numbers and
  hard-won constraints the next session must not rediscover.
- `## Git State` — per repo add `Checkout:` (main checkout, or linked worktree
  of the main path — from `git rev-parse --git-common-dir`), ahead/behind from
  `git status -sb`, and `PR:` from `gh pr view` where available. Drop any
  line you cannot determine.
- `## In-Flight` — unfinished work (half-applied edits, running processes,
  pending reviews, uncommitted experiments) with how to resume or clean it up.
- `## Open Questions` — unresolved questions, who decides, and the default
  assumed.
- `## Suggested Skills` — list only skills the next session's state checklist
  does not already load.

### `## Document Files` — compute the list yourself

On this warm path the extension does not gather the list for you. Before
composing the document, derive it under the same definition the extension
uses:

- Files you wrote or edited this session (your own `write`/`edit` calls)
  are `in-session`.
- Files shown by `git status --short --untracked-files=all` (run it per
  relevant repo) that you did not touch in-session are `git-only`.
- Only document files count: `.md`, `.txt`, `.rst`, `.adoc`. Never list
  anything under `node_modules/`, `.git/`, `dist/`, `build/`,
  `$PI_CODING_AGENT_DIR/tmp/`, or handoff staging locations. Omit the
  section when nothing qualifies.

Non-negotiable rules:

- **REDACT** all secrets, credentials, tokens, and PII as `[REDACTED]`.
- **Reference** artifacts (specs, plans, ADRs, issues) by path/URL — never
  duplicate their content.
- **`## Next Task` is the new session's first instruction.** It must state the
  actual WORK to continue — never instructions about the handoff itself, never
  "verify the handoff", never meta-commentary. If a goal was given, the Next
  Task serves that goal.
- **Provenance header is machine-stamped.** The extension prepends the
  `<!-- pi-handoff … -->` line to the new session's first message — do NOT
  write that header; it is never model-authored.
- End your document at `## Next Task` — write nothing after it.

## The `continue` tool

- **Purpose**: stage the `/continue` command that launches the new session.
  It is the LAST step — call it with the filled template as
  `{"document": …}` (first section through ## Next Task, full text inline;
  nothing is written to disk).
- **Validate-first**: it rejects the document (isError result) if
  `## Next Task` is missing or empty. Fix the document text and re-call with
  the full corrected document.
- **After success**: stop. Auto-submit (herdr/tmux) or the user's Enter runs
  `/continue`, which creates the new session — its first message is your
  filled document, with the machine-stamped provenance line and, when the
  old session ran under pi-session-states, the session-state line.

## Session state: keep or route

When this session runs under pi-session-states, the handoff either keeps the
current session state (the new session resumes in it with its done marks
carried) or routes through classify (nothing is carried; your `## Next Task`
names the target state).

- No `nextState` keeps the current state — the right call when you hand off
  just to shed context.
- `nextState` is required whenever `## Next Task` names a different session state than the current one, and must match it; omit it to keep the current state — the parameter, not the document, decides keep vs route.
- The `Session state: …` line under the provenance line is machine-written
  by the extension and states what was seeded. Do not write it.

## `/continue [text]`

- `/continue` (no argument) — relaunches from the newest `continue` tool call
  in this session: manual recovery when auto-submit missed, and it survives
  restarts (the document rides the session history).
- `/continue <text>` — no handoff involved: the text is sent AS-IS as a new
  session's live message. (An old-style document path typed here is just
  text.)
