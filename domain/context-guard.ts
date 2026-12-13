/**
 * Context guard — the pure decisions: config resolution, role intake parsing,
 * the nudge gate and the nudge text. The subscriptions and in-memory runtime
 * live in infrastructure/context-guard.ts.
 *
 * The guard nudges a manager or lead, once per session, to hand off while it is
 * idle and its context has passed a token threshold and grown since the first
 * measurement.
 */

export const GUARD_CUSTOM_TYPE = "handoff-guard";
export const GUARD_STATUS_KEY = "handoff-guard";

const HANDOFF_ORIGIN_CUSTOM_TYPE = "handoff-origin";
const ROLE_ENTRY_CUSTOM_TYPE = "session-states:role";
const ROLE_ENTRY_VERSION = 1;
const GUARD_ROLES: ReadonlySet<string> = new Set(["manager", "lead"]);
const ACTIVE_MODE = "active";

export interface ContextGuardConfig {
	enabled: boolean;
	/** Context size (tokens) at which a nudge becomes possible. */
	tokens: number;
	/** Required growth over the first measurement before a nudge. */
	growthMargin: number;
	/** A handed-off session with fewer assistant turns than this gets a notice, not a nudge. */
	cooldownTurns: number;
}

export const DEFAULT_GUARD_CONFIG: ContextGuardConfig = {
	enabled: true,
	tokens: 100_000,
	growthMargin: 20_000,
	cooldownTurns: 10,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function finiteNumberOr(
	value: unknown,
	fallback: number,
	accepts: (n: number) => boolean,
): number {
	return typeof value === "number" && Number.isFinite(value) && accepts(value)
		? value
		: fallback;
}

/** Parse the `handoff.contextGuard` block; any invalid key falls back to its default. */
export function resolveGuardConfig(raw: unknown): ContextGuardConfig {
	const block = isRecord(raw) ? raw : {};
	return {
		enabled:
			typeof block.enabled === "boolean"
				? block.enabled
				: DEFAULT_GUARD_CONFIG.enabled,
		tokens: finiteNumberOr(
			block.tokens,
			DEFAULT_GUARD_CONFIG.tokens,
			(n) => n > 0,
		),
		growthMargin: finiteNumberOr(
			block.growthMargin,
			DEFAULT_GUARD_CONFIG.growthMargin,
			(n) => n >= 0,
		),
		cooldownTurns: finiteNumberOr(
			block.cooldownTurns,
			DEFAULT_GUARD_CONFIG.cooldownTurns,
			(n) => n >= 0,
		),
	};
}

// ── session-states role/state intake ──────────────────────────────────────

/** The role and, when known, the mode and state pi-session-states reports. */
export interface GuardRoleState {
	role: string | null;
	mode: string | null;
	state: string | null;
}

/** `session-states:role` bus payload → role (null = no role); other shapes → undefined. */
export function readRoleEvent(
	data: unknown,
): { role: string | null } | undefined {
	if (!isRecord(data) || data.v !== ROLE_ENTRY_VERSION) return undefined;
	if (data.role !== null && typeof data.role !== "string") return undefined;
	return { role: data.role };
}

/** `session-states:state` bus payload → role/mode/state; other shapes → undefined. */
export function readStateEvent(data: unknown): GuardRoleState | undefined {
	const role = readRoleEvent(data);
	if (role === undefined || !isRecord(data)) return undefined;
	return {
		role: role.role,
		mode: typeof data.mode === "string" ? data.mode : null,
		state: typeof data.state === "string" ? data.state : null,
	};
}

/** Newest `session-states:role` custom entry on a branch carrying a string role. */
export function readRoleEntry(
	branch: readonly unknown[],
): { role: string } | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (!isRecord(entry) || entry.type !== "custom") continue;
		if (entry.customType !== ROLE_ENTRY_CUSTOM_TYPE) continue;
		const data = entry.data;
		if (!isRecord(data) || data.v !== ROLE_ENTRY_VERSION) continue;
		if (typeof data.role === "string") return { role: data.role };
	}
	return undefined;
}

/** True when any `handoff-guard` custom entry exists (pass ALL session entries, not one branch). */
export function hasGuardEntry(entries: readonly unknown[]): boolean {
	return entries.some(
		(entry) =>
			isRecord(entry) &&
			entry.type === "custom" &&
			entry.customType === GUARD_CUSTOM_TYPE,
	);
}

/**
 * Assistant messages after the first `handoff-origin` message entry on a
 * branch; null when the branch has no origin (not a handed-off session).
 */
export function turnsSinceOrigin(branch: readonly unknown[]): number | null {
	const originIndex = branch.findIndex(
		(entry) =>
			isRecord(entry) &&
			entry.type === "message" &&
			isRecord(entry.message) &&
			entry.message.customType === HANDOFF_ORIGIN_CUSTOM_TYPE,
	);
	if (originIndex === -1) return null;
	return branch.slice(originIndex + 1).filter(
		(entry) =>
			isRecord(entry) &&
			entry.type === "message" &&
			isRecord(entry.message) &&
			entry.message.role === "assistant",
	).length;
}

function isGuardRole(role: string | null): role is string {
	return role !== null && GUARD_ROLES.has(role);
}

function isGuardActive(
	roleState: GuardRoleState,
	hasUI: boolean,
): roleState is GuardRoleState & { state: string } {
	return (
		isGuardRole(roleState.role) &&
		roleState.mode === ACTIVE_MODE &&
		typeof roleState.state === "string" &&
		roleState.state !== "" &&
		hasUI
	);
}

/**
 * The `handoff-guard` status text: a reason when a manager/lead has the guard
 * off, `undefined` to clear it (guard on, or another role), `null` for "no role
 * known — make no status call".
 */
export function guardStatusText(
	roleState: GuardRoleState,
	hasUI: boolean,
): string | undefined | null {
	if (roleState.role === null) return null;
	if (!isGuardRole(roleState.role) || isGuardActive(roleState, hasUI)) {
		return undefined;
	}
	if (roleState.mode === ACTIVE_MODE) {
		return hasUI
			? `guard off — role ${roleState.role}, mode active, no state`
			: `guard off — role ${roleState.role}, no UI`;
	}
	return `guard off — role ${roleState.role}, mode ${roleState.mode ?? "unknown"}`;
}

// ── the nudge gate ────────────────────────────────────────────────────────

export interface NudgeInput {
	config: ContextGuardConfig;
	roleState: GuardRoleState;
	hasUI: boolean;
	/** Context tokens read now; null when unknown. */
	tokens: number | null;
	/** First measured tokens before this read; null when this read is the first. */
	baseline: number | null;
	/** A `handoff-guard` entry exists anywhere in the session. */
	alreadyNudged: boolean;
	/** The `continue` tool staged `/continue` (bus signal). */
	continueStaged: boolean;
	/** `/handoff` or `/continue` is running. */
	commandRunning: boolean;
	/** The editor holds a `/continue` to be submitted. */
	continuePending: boolean;
	compacting: boolean;
	/** Assistant turns since `handoff-origin` on this branch; null when none. */
	turnsSinceOrigin: number | null;
	/** Agent not idle or messages queued. */
	streaming: boolean;
	/** Open async subagent runs / live background jobs. */
	openWork: number;
}

export type NudgeSkipReason =
	| "guard-off"
	| "already-nudged"
	| "tokens-unknown"
	| "no-baseline"
	| "below-threshold"
	| "no-growth"
	| "continue-staged"
	| "command-running"
	| "continue-pending"
	| "compacting"
	| "streaming"
	| "open-work";

export type NudgeDecision =
	| { nudge: true; tokens: number; state: string }
	| { nudge: false; reason: NudgeSkipReason }
	| { nudge: false; reason: "cooldown"; tokens: number };

function skip(reason: NudgeSkipReason): NudgeDecision {
	return { nudge: false, reason };
}

/** Decide whether this settle should nudge; the first failing gate names the skip. */
export function decideNudge(input: NudgeInput): NudgeDecision {
	const { config, roleState, tokens, baseline } = input;
	if (!isGuardActive(roleState, input.hasUI)) return skip("guard-off");
	if (input.alreadyNudged) return skip("already-nudged");
	if (tokens === null) return skip("tokens-unknown");
	if (baseline === null) return skip("no-baseline");
	if (tokens < config.tokens) return skip("below-threshold");
	if (tokens < baseline + config.growthMargin) return skip("no-growth");
	if (input.continueStaged) return skip("continue-staged");
	if (input.commandRunning) return skip("command-running");
	if (input.continuePending) return skip("continue-pending");
	if (input.compacting) return skip("compacting");
	if (input.streaming) return skip("streaming");
	if (input.openWork > 0) return skip("open-work");
	const turns = input.turnsSinceOrigin;
	if (turns !== null && turns < config.cooldownTurns) {
		return { nudge: false, reason: "cooldown", tokens };
	}
	return { nudge: true, tokens, state: roleState.state };
}

/** The UI notice for a handed-off session that would have been nudged. */
export const COOLDOWN_NOTICE =
	"Context is high, but this session was just handed off — no handoff suggested.";

function roundedKiloTokens(tokens: number): number {
	return Math.round(tokens / 1000);
}

/** The one-line notice shown in the UI. */
export function buildNudgeNotice(tokens: number, state: string): string {
	return `Context ~${roundedKiloTokens(tokens)}k tokens — handoff suggested (state ${state})`;
}

/** The agent message: hand off, keep `state`, re-enter it and WAIT. */
/**
 * The `## Next Task` a nudged handoff carries, verbatim. The resumed session
 * waits: any extra step the old session adds (verify, re-mark, route) is one
 * the new session acts on, so the line forbids them by name.
 */
export function nextTaskWaitLine(state: string): string {
	return (
		`Re-enter \`${state}\` and WAIT. Do not re-dispatch work already in flight; the ledger/epic is the source of truth. ` +
		"Until the user or an intercom message gives new work, make no tool calls except reading files: no bash, edit, write, state_check or state_transition. " +
		"If a session-states reminder lists unmet items, reply that you are waiting and change nothing."
	);
}

export function buildNudgeMessage(tokens: number, state: string): string {
	return [
		`Context is at about ${roundedKiloTokens(tokens)}k tokens — time to hand off. You are idle in state \`${state}\`. Do this now:`,
		"1. Load the pi-handoff skill.",
		`2. Write the handoff document and call the \`continue\` tool without \`nextState\`, so the new session keeps \`${state}\`.`,
		`3. Make \`## Next Task\` exactly the next line, copied verbatim, with no other steps added:`,
		nextTaskWaitLine(state),
		"Then stop.",
	].join("\n");
}
