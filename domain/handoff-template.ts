/**
 * Shared handoff output template.
 *
 * Single source of truth for the handoff document contract, used by BOTH
 * generation paths:
 *
 * - detached (`buildSystemPrompt` in application/prompt-generator.ts): the
 *   template is embedded in the system prompt of a one-off LLM call.
 * - skill (skills/pi-handoff/SKILL.md): the fenced document-contract block
 *   mirrors this constant byte-for-byte — byte-equality is enforced by
 *   test/smoke.ts, not by a "keep in sync" note.
 *
 * Keep these constants byte-stable: the detached prompt's output shape and
 * the skill-authored doc shape must stay identical so `/continue` can
 * process either.
 */

/**
 * Version of the document contract HANDOFF_OUTPUT_TEMPLATE encodes.
 * Bumped whenever the section set changes (v2 added `## Document Files`; v3 added Role & Brief, Session State,
 * Key Facts, In-Flight, Open Questions).
 */
export const HANDOFF_TEMPLATE_VERSION = 3;

/**
 * Goal-conditional framing block. Identical wording in both modes.
 */
export function handoffGoalBlock(goal: string | null): string {
 return goal
  ? `The user has indicated the next session should focus on: "${goal}". Tailor the entire handoff doc toward this goal — emphasise relevant context, de-prioritise unrelated work, and make the next task align with this focus.`
  : `No explicit goal was provided. Read the conversation and infer the most logical next task or continuation. Use it as the ## Next Task section.`;
}

/**
 * Non-negotiable content rules (redaction, artifact dedup, skills section).
 */
export const HANDOFF_CRITICAL_RULES = `CRITICAL RULES:
1. REDACT all sensitive information — API keys, passwords, tokens, credentials, secrets, and personally identifiable information (PII). Replace with [REDACTED] placeholders. Never reproduce secrets in the output.
2. Do NOT duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs). Reference them by file path or URL instead. Summarise the key decisions or outcomes briefly but point to the source artifact for full detail.
3. Include a Suggested Skills section recommending skills the new agent should invoke based on the work context and task type — only skills the next session's state checklist does not already load.`;

/**
 * The exact output format — from `## Role & Brief` through the `## Next Task`
 * section. Sections before this in each mode's prompt provide the framing;
 * the IMPORTANT footer differs per mode (detached: stdout discipline,
 * in-session: file content discipline).
 */
export const HANDOFF_OUTPUT_TEMPLATE = `## Role & Brief
[Who you were in this session (role, agent or persona) and the brief you worked to — standing instructions, constraints, definition of done. 2-5 terse bullets. Omit the section when there was no distinct role or brief.]

## Session State
[Mode (active | off | dormant | unset), current state, done checklist marks as \`- <id> — <evidence>\`, the transition path (e.g. classify → plan → build), and whether this handoff keeps the state or routes — with the tentative next state when it routes. Omit the section when session states are not in use.]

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
[One \`- <path> — <in-session|git-only> — <optional one-line what-it-is>\` line per document file created or edited this session — omit the section when there are none. The annotation is optional for git-only rows.]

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
[Clear, actionable statement of the goal for this new session]`;
