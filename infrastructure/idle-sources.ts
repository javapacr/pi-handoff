/**
 * Idle sources for the context guard: work that keeps a manager/lead busy
 * without the agent streaming (open async subagent runs, live background jobs).
 *
 * The gate reads one number, `openWorkCount`. Intercom waits are never read:
 * they count as idle.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const SUBAGENT_STARTED_CHANNEL = "subagent:async-started";
const SUBAGENT_COMPLETE_CHANNEL = "subagent:async-complete";
const BACKGROUND_JOB_RUNTIME_KEY = "pi-background-job.runtime";
const DOWNSTREAM_WATCHER_MARKER = "watch-downstream";

export interface SubagentRunTracker {
	/** Number of async subagent runs started and not yet completed. */
	count(): number;
	dispose(): void;
}

function readRunId(data: unknown): string | null {
	if (typeof data !== "object" || data === null) return null;
	const { runId, id } = data as { runId?: unknown; id?: unknown };
	for (const candidate of [runId, id]) {
		if (typeof candidate === "string" && candidate !== "") return candidate;
	}
	return null;
}

/**
 * Track open async subagent runs from pi-subagents' bus events. A workflow
 * coordinator is not counted (its leaves announce themselves); any complete
 * releases its run, failed or interrupted included. Runs are not filtered by
 * session id.
 */
export function trackSubagentRuns(pi: ExtensionAPI): SubagentRunTracker {
	const open = new Set<string>();
	const handlers: Array<[string, (data: unknown) => void]> = [
		[
			SUBAGENT_STARTED_CHANNEL,
			(data) => {
				const id = readRunId(data);
				if (id === null || (data as { mode?: unknown }).mode === "workflow") {
					return;
				}
				open.add(id);
			},
		],
		[
			SUBAGENT_COMPLETE_CHANNEL,
			(data) => {
				const id = readRunId(data);
				if (id !== null) open.delete(id);
			},
		],
	];
	// pi.events.on returns an unsubscribe; tolerate hosts that return nothing.
	const unsubscribers = handlers
		.map(([channel, handler]) => pi.events.on(channel, handler))
		.filter((off): off is () => void => typeof off === "function");
	return {
		count: () => open.size,
		dispose: () => {
			for (const off of unsubscribers) off();
			unsubscribers.length = 0;
			open.clear();
		},
	};
}

/** Live background jobs of this session, read from pi-background-job's global; 0 for any unrecognised shape. */
function liveJobCount(ctx: ExtensionContext): number {
	const runtime = (globalThis as Record<symbol, unknown>)[
		Symbol.for(BACKGROUND_JOB_RUNTIME_KEY)
	];
	if (typeof runtime !== "object" || runtime === null) return 0;
	const live = (runtime as { live?: unknown }).live;
	if (!(live instanceof Map)) return 0;
	const sessionId = ctx.sessionManager.getSessionId();
	let count = 0;
	for (const entry of live.values()) {
		if (typeof entry !== "object" || entry === null) continue;
		const { job, exited } = entry as { job?: unknown; exited?: unknown };
		if (typeof job !== "object" || job === null) continue;
		const { sessionId: jobSession, command } = job as {
			sessionId?: unknown;
			command?: unknown;
		};
		if (jobSession !== sessionId || exited === true) continue;
		if (
			typeof command === "string" &&
			command.includes(DOWNSTREAM_WATCHER_MARKER)
		) {
			continue;
		}
		count++;
	}
	return count;
}

/** Count of open work items for this session: async subagent runs plus live background jobs. */
export function openWorkCount(
	ctx: ExtensionContext,
	tracker: SubagentRunTracker,
): number {
	return tracker.count() + liveJobCount(ctx);
}
