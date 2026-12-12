/**
 * Idle sources for the context guard: work that keeps a manager/lead busy
 * without the agent streaming (open async subagent runs, live background jobs).
 *
 * The seam exists so the guard's gate reads one number; no source is wired yet.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Count of open work items for this session; 0 until sources are wired. */
export function openWorkCount(_ctx: ExtensionContext): number {
	return 0;
}
