# pi-handoff docs index

Cursor: `main @ 8715735` — the repo state this index describes (epic #6 merged, 0.2.0; epic #10 W1–W4 merged, 0.3.0, proved GO and closed).

Usage, config, and architecture live in [`../README.md`](../README.md); the shipped skill is [`../skills/pi-handoff/SKILL.md`](../skills/pi-handoff/SKILL.md).

## docs/

- [backlog.md](backlog.md) — backlog status board; one row per item in `backlog/`.

## docs/design/

- [2026-09-13-template-unification.md](design/2026-09-13-template-unification.md) — template unification: three backlog items, one handoff-document contract.
- [2026-09-13-no-doc-rehaul.md](design/2026-09-13-no-doc-rehaul.md) — no-doc rehaul: warm path passes the filled template inline, cold path launches directly.
- [2026-10-07-pi-1.0-conformance.md](design/2026-10-07-pi-1.0-conformance.md) — pi 1.0 conformance: typebox peer, `agent_settled` auto-submit, shutdown cleanup, `continue` exposure/annotations, dev pins.
- [2026-11-16-handoff-session-state-carry.md](design/2026-11-16-handoff-session-state-carry.md) — handoff keeps the session state unless routed (`--keep-state`/`--route`/`nextState`), stamp line, no closing Phase Adherence; template v3 and the detached `## Session State` block.
- [2026-12-13-idle-context-guard.md](design/2026-12-13-idle-context-guard.md) — idle-gated context guard: one handoff nudge for managers and leads at high context, same-state WAIT, cooldown, 0.3.0, live check.

## docs/backlog/

- [bedrock-validation-error.md](backlog/bedrock-validation-error.md) — detached generation bypasses pi's model runtime (Bedrock `Validation error`).
- [cache-retention-none.md](backlog/cache-retention-none.md) — `cacheRetention: "none"` on the detached generation call.
- [cost-tracking-cost-jsonl.md](backlog/cost-tracking-cost-jsonl.md) — cost tracking for summarization (`cost.jsonl`).
- [detached-payload-size.md](backlog/detached-payload-size.md) — whether the cold path's detached payload still earns its keep.
- [effort-anthropic-direct.md](backlog/effort-anthropic-direct.md) — `handoff.effort` unmapped on anthropic-direct.
- [fast-path-payload-pipeline.md](backlog/fast-path-payload-pipeline.md) — tiered payload pipeline for fast detached generation.
- [handoff-template-rehaul.md](backlog/handoff-template-rehaul.md) — agent-driven template-based generation rehaul.
- [in-session-handoff-mode.md](backlog/in-session-handoff-mode.md) — `handoff.type: "in-session"` mode.
- [pending-autosubmit-orphan.md](backlog/pending-autosubmit-orphan.md) — orphan `pendingAutoSubmit` stray Enter; reassessed after pi 1.0 conformance; pending-flag TTL raised to 180s (W1).
- [pi-cache-window.md](backlog/pi-cache-window.md) — idle prompt-cache countdown + cold-resume advisor idea.
- [pi-compact-extension.md](backlog/pi-compact-extension.md) — own compaction extension via `session_before_compact`.
- [skip-tool-calls-serialization.md](backlog/skip-tool-calls-serialization.md) — skip-list for tool calls in session-JSONL parsing.
- [unified-template-continue-linkage.md](backlog/unified-template-continue-linkage.md) — one template for all handoff styles; `/continue` previous-session linkage.
