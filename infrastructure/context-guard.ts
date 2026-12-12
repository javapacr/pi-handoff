/**
 * Context guard runtime: bus + lifecycle subscriptions and the in-memory
 * state behind domain/context-guard.ts's pure decisions.
 *
 * Registers nothing when `handoff.contextGuard.enabled` is false or the
 * process is a pi-subagents child (PI_SUBAGENT_CHILD). The nudge is delivered
 * only on `agent_settled`, after every gate passes, in this order: persist the
 * `handoff-guard` entry, notify the UI, send the agent message. A session
 * handed off fewer than `cooldownTurns` assistant turns ago gets the entry and
 * a notice instead, and no message.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	buildNudgeMessage,
	buildNudgeNotice,
	COOLDOWN_NOTICE,
	decideNudge,
	GUARD_CUSTOM_TYPE,
	GUARD_STATUS_KEY,
	guardStatusText,
	hasGuardEntry,
	readRoleEntry,
	readRoleEvent,
	readStateEvent,
	resolveGuardConfig,
	turnsSinceOrigin,
	type GuardRoleState,
} from "../domain/context-guard";
import { replaySessionStates } from "../domain/session-state-carry";
import type { HandoffSettings } from "../domain/types";
import { HANDOFF_CHANNELS } from "./event-channels";
import { PENDING_FLAG_TIMEOUT_MS } from "./event-registration";
import {
	openWorkCount,
	trackSubagentRuns,
	type SubagentRunTracker,
} from "./idle-sources";

const ROLE_CHANNEL = "session-states:role";
const STATE_CHANNEL = "session-states:state";
const QUERY_CHANNEL = "session-states:query";
const BUS_PAYLOAD_VERSION = 1;

/** A compaction that emitted neither completion event stops counting after this. */
const COMPACTION_STALE_MS = 300_000;

interface GuardRuntime extends GuardRoleState {
	/** Context tokens at the first measurement of this session; null until measured. */
	baseline: number | null;
	/** When `continue` staged `/continue`; null when nothing is staged. */
	continueStagedSince: number | null;
	commandRunning: boolean;
	compactingSince: number | null;
	/** Session ctx kept for bus handlers, which get none; stale after replacement. */
	ctx: ExtensionContext | null;
	statusShown: boolean;
}

function freshRuntime(ctx: ExtensionContext | null): GuardRuntime {
	return {
		role: null,
		mode: null,
		state: null,
		baseline: null,
		continueStagedSince: null,
		commandRunning: false,
		compactingSince: null,
		ctx,
		statusShown: false,
	};
}

function readTokens(ctx: ExtensionContext): number | null {
	const tokens = ctx.getContextUsage()?.tokens;
	return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : null;
}

function editorHoldsContinue(ctx: ExtensionContext): boolean {
	try {
		return ctx.ui.getEditorText().trimStart().startsWith("/continue");
	} catch {
		return false;
	}
}

export function registerContextGuard(
	pi: ExtensionAPI,
	settings: HandoffSettings | null,
): void {
	const config = resolveGuardConfig(settings?.contextGuard);
	if (!config.enabled || process.env.PI_SUBAGENT_CHILD) return;

	let runtime = freshRuntime(null);
	let unsubscribers: Array<() => void> = [];
	let subscribed = false;
	let runTracker: SubagentRunTracker | null = null;

	/** Show why a manager/lead has the guard off; clear it otherwise. */
	function refreshStatus(): void {
		const ctx = runtime.ctx;
		if (!ctx) return;
		try {
			const text = guardStatusText(runtime, ctx.hasUI);
			if (text === null) {
				if (!runtime.statusShown) return;
				ctx.ui.setStatus(GUARD_STATUS_KEY, undefined);
				runtime.statusShown = false;
				return;
			}
			ctx.ui.setStatus(GUARD_STATUS_KEY, text);
			runtime.statusShown = text !== undefined;
		} catch {
			// stale ctx after session replacement
		}
	}

	function onRoleEvent(data: unknown): void {
		const event = readRoleEvent(data);
		if (!event) return;
		runtime.role = event.role;
		refreshStatus();
	}

	function onStateEvent(data: unknown): void {
		const event = readStateEvent(data);
		if (!event) return;
		runtime.role = event.role;
		runtime.mode = event.mode;
		runtime.state = event.state;
		refreshStatus();
	}

	function subscribe(): void {
		if (subscribed) return;
		subscribed = true;
		const channels: Array<[string, (data: unknown) => void]> = [
			[ROLE_CHANNEL, onRoleEvent],
			[STATE_CHANNEL, onStateEvent],
			[
				HANDOFF_CHANNELS.tuiFilledHandoff,
				() => {
					runtime.continueStagedSince = Date.now();
				},
			],
			[
				HANDOFF_CHANNELS.commandStart,
				() => {
					runtime.commandRunning = true;
				},
			],
			[
				HANDOFF_CHANNELS.commandComplete,
				() => {
					runtime.continueStagedSince = null;
					runtime.commandRunning = false;
				},
			],
		];
		// pi.events.on returns an unsubscribe; tolerate hosts that return nothing.
		unsubscribers = channels
			.map(([channel, handler]) => pi.events.on(channel, handler))
			.filter((off): off is () => void => typeof off === "function");
		runTracker = trackSubagentRuns(pi);
	}

	function unsubscribe(): void {
		for (const off of unsubscribers) off();
		unsubscribers = [];
		runTracker?.dispose();
		runTracker = null;
		subscribed = false;
	}

	function recordBaseline(ctx: ExtensionContext): void {
		if (runtime.baseline !== null) return;
		runtime.baseline = readTokens(ctx);
	}

	function isCompacting(): boolean {
		return (
			runtime.compactingSince !== null &&
			Date.now() - runtime.compactingSince < COMPACTION_STALE_MS
		);
	}

	/** Staged only while younger than the auto-submit flag timeout (a stale stage must not mute the guard). */
	function isContinueStaged(): boolean {
		return (
			runtime.continueStagedSince !== null &&
			Date.now() - runtime.continueStagedSince < PENDING_FLAG_TIMEOUT_MS
		);
	}

	subscribe();

	pi.on("session_start", (_event, ctx) => {
		runtime = freshRuntime(ctx);
		subscribe();
		const branch = ctx.sessionManager.getBranch();
		const roleEntry = readRoleEntry(branch);
		if (roleEntry) runtime.role = roleEntry.role;
		const replay = replaySessionStates(branch);
		if (replay.kind === "ok") {
			runtime.mode = replay.state.mode;
			runtime.state = replay.state.current;
		}
		refreshStatus();
		pi.events.emit(QUERY_CHANNEL, { v: BUS_PAYLOAD_VERSION });
	});

	pi.on("session_shutdown", () => {
		unsubscribe();
		runtime = freshRuntime(null);
	});

	pi.on("session_before_compact", () => {
		runtime.compactingSince = Date.now();
	});
	pi.on("session_compact", () => {
		runtime.compactingSince = null;
		// The context just shrank: re-baseline on the next read so a large
		// resumed session that compacts can still grow into a nudge.
		runtime.baseline = null;
	});
	pi.on("session_compact_failed", () => {
		runtime.compactingSince = null;
	});

	pi.on("turn_end", (_event, ctx) => {
		recordBaseline(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		const tokens = readTokens(ctx);
		const baselineBeforeRead = runtime.baseline;
		recordBaseline(ctx);

		const decision = decideNudge({
			config,
			roleState: runtime,
			hasUI: ctx.hasUI,
			tokens,
			baseline: baselineBeforeRead,
			alreadyNudged: hasGuardEntry(ctx.sessionManager.getEntries()),
			continueStaged: isContinueStaged(),
			commandRunning: runtime.commandRunning,
			continuePending: editorHoldsContinue(ctx),
			compacting: isCompacting(),
			turnsSinceOrigin: turnsSinceOrigin(ctx.sessionManager.getBranch()),
			streaming: !ctx.isIdle() || ctx.hasPendingMessages(),
			openWork: runTracker ? openWorkCount(ctx, runTracker) : 0,
		});
		if (!decision.nudge) {
			if (decision.reason === "cooldown") {
				pi.appendEntry(GUARD_CUSTOM_TYPE, {
					v: 1,
					outcome: "cooldown",
					tokens: decision.tokens,
					at: Date.now(),
				});
				ctx.ui.notify(COOLDOWN_NOTICE, "info");
			}
			return;
		}

		pi.appendEntry(GUARD_CUSTOM_TYPE, {
			v: 1,
			outcome: "nudged",
			tokens: decision.tokens,
			at: Date.now(),
		});
		ctx.ui.notify(buildNudgeNotice(decision.tokens, decision.state), "info");
		pi.sendMessage(
			{
				customType: GUARD_CUSTOM_TYPE,
				content: buildNudgeMessage(decision.tokens, decision.state),
				display: true,
			},
			{ triggerTurn: true },
		);
	});
}
