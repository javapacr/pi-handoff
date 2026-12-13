/**
 * Context-guard checks (W1). Every check is named `[guard-<key>] <text>` so
 * `scripts/guard-check.sh <key>` can find it in `npm test` output. Modules are
 * imported from the staged tree; the mocks (pi.on store, a real event bus,
 * ctx accessors) are built here from smoke.ts's.
 *
 * Fixtures follow pi-session-states' event shapes: bus `session-states:role`
 * {v:1, role, source}, `session-states:state` {v:1, role, state, mode},
 * `session-states:query` {v:1}; entries `session-states:role` {v:1, role,
 * source} (no `kind`) and `session-states:transition` {v:1, kind, to}.
 */
import { join } from "node:path";

type Check = (name: string, cond: boolean, extra?: unknown) => void;

const ROLE = "session-states:role";
const STATE = "session-states:state";
const QUERY = "session-states:query";

interface Session {
	role: string;
	state: string;
	mode: string;
}

interface EnvOptions {
	settings?: unknown;
	/** What the session-states stand-in answers to a query; null = emits nothing. */
	session?: Session | null;
	branch?: any[];
	entries?: any[];
	hasUI?: boolean;
	/** Like smoke's mock bus: `events.on` returns nothing instead of an unsubscribe. */
	busReturnsVoid?: boolean;
}

const LEAD_WAIT: Session = { role: "lead", state: "wait", mode: "active" };

/** pi-session-states' `session-states:role` entry (no `kind`). */
function roleEntry(role: string) {
	return {
		type: "custom",
		customType: "session-states:role",
		data: { v: 1, role, source: "detected" },
	};
}

const WAIT_TRANSITION = {
	type: "custom",
	customType: "session-states:transition",
	data: { v: 1, kind: "transition", to: "wait" },
};

export async function runGuardSmoke({
	repo,
	check,
}: {
	repo: string;
	check: Check;
}): Promise<void> {
	const { registerContextGuard } = await import(
		join(repo, "infrastructure/context-guard.ts")
	);
	const guardDomain = await import(join(repo, "domain/context-guard.ts"));
	const { replaySessionStates } = await import(
		join(repo, "domain/session-state-carry.ts")
	);
	const { resolveGuardConfig, buildNudgeMessage, decideNudge } = guardDomain;

	function makeEnv(opts: EnvOptions = {}) {
		const session = opts.session === undefined ? LEAD_WAIT : opts.session;
		const hooks = new Map<string, Function[]>();
		const busHandlers = new Map<string, Function[]>();
		const emitted: Array<{ ch: string; payload: any }> = [];
		const order: string[] = [];
		const sent: Array<{ message: any; options: any }> = [];
		const appended: Array<{ customType: string; data: any }> = [];
		const notices: Array<{ text: string; level: string }> = [];
		const statuses: Array<{ key: string; text: string | undefined }> = [];
		const entries: any[] = opts.entries ?? [];

		const env = {
			tokens: null as number | null,
			idle: true,
			pending: false,
			editorText: "",
			sent,
			appended,
			notices,
			statuses,
			emitted,
			order,
			hooks,
			busHandlers,
			entries,
			ctx: null as any,
			pi: null as any,
			emit(ch: string, payload: any) {
				emitted.push({ ch, payload });
				for (const handler of [...(busHandlers.get(ch) ?? [])]) handler(payload);
				if (ch === QUERY && session) {
					env.emit(ROLE, { v: 1, role: session.role, source: "detected" });
					env.emit(STATE, {
						v: 1,
						role: session.role,
						state: session.state,
						mode: session.mode,
					});
				}
			},
			run(event: string, payload: any = {}) {
				for (const handler of hooks.get(event) ?? [])
					handler({ type: event, ...payload }, env.ctx);
			},
			start() {
				env.run("session_start", { reason: "startup" });
			},
			turnEnd(tokens: number | null) {
				env.tokens = tokens;
				env.run("turn_end");
			},
			settle(tokens: number | null) {
				env.tokens = tokens;
				env.run("agent_settled");
			},
		};

		env.pi = {
			on: (event: string, handler: Function) => {
				hooks.set(event, [...(hooks.get(event) ?? []), handler]);
			},
			events: {
				on: (ch: string, handler: Function) => {
					busHandlers.set(ch, [...(busHandlers.get(ch) ?? []), handler]);
					if (opts.busReturnsVoid) return undefined;
					return () => {
						busHandlers.set(
							ch,
							(busHandlers.get(ch) ?? []).filter((h) => h !== handler),
						);
					};
				},
				emit: env.emit,
			},
			appendEntry: (customType: string, data: any) => {
				order.push("appendEntry");
				appended.push({ customType, data });
				entries.push({ type: "custom", customType, data });
			},
			sendMessage: (message: any, options: any) => {
				order.push("sendMessage");
				sent.push({ message, options });
			},
		};
		env.ctx = {
			hasUI: opts.hasUI ?? true,
			isIdle: () => env.idle,
			hasPendingMessages: () => env.pending,
			getContextUsage: () => ({
				tokens: env.tokens,
				contextWindow: 200_000,
				percent: null,
			}),
			sessionManager: {
				getEntries: () => entries,
				getBranch: () => opts.branch ?? [],
				getSessionId: () => "S1",
			},
			ui: {
				notify: (text: string, level: string) => {
					order.push("notify");
					notices.push({ text, level });
				},
				setStatus: (key: string, text: string | undefined) =>
					statuses.push({ key, text }),
				getEditorText: () => env.editorText,
			},
		};

		registerContextGuard(env.pi, opts.settings ?? null);
		return env;
	}

	type Env = ReturnType<typeof makeEnv>;

	/** Start, take a low baseline read, then settle at a context past the threshold. */
	function fire(env: Env, base = 40_000, at = 130_000): void {
		env.start();
		env.turnEnd(base);
		env.settle(at);
	}

	/** A gate holds the nudge while `block` is in effect and lets it through after `release`. */
	function gate(block: (env: Env) => void, release: (env: Env) => void) {
		const env = makeEnv();
		env.start();
		env.turnEnd(40_000);
		block(env);
		env.settle(130_000);
		const heldBack = env.sent.length === 0 && env.notices.length === 0;
		release(env);
		env.settle(130_000);
		return { heldBack, firedAfter: env.sent.length === 1 };
	}

	// ── config ──
	{
		const defaults = resolveGuardConfig(undefined);
		check(
			"[guard-config-defaults] absent block → enabled, 100k, margin 20k, cooldown 10",
			JSON.stringify(defaults) ===
				JSON.stringify({
					enabled: true,
					tokens: 100000,
					growthMargin: 20000,
					cooldownTurns: 10,
				}),
			JSON.stringify(defaults),
		);
		const parsed = resolveGuardConfig({
			enabled: false,
			tokens: 50000,
			growthMargin: 0,
			cooldownTurns: 3,
		});
		check(
			"[guard-config-valid] valid keys are taken (margin 0 allowed)",
			JSON.stringify(parsed) ===
				JSON.stringify({
					enabled: false,
					tokens: 50000,
					growthMargin: 0,
					cooldownTurns: 3,
				}),
			JSON.stringify(parsed),
		);
		const invalid = resolveGuardConfig({
			enabled: "yes",
			tokens: 0,
			growthMargin: -1,
			cooldownTurns: Number.NaN,
		});
		check(
			"[guard-config-invalid] invalid keys fall back to their defaults",
			JSON.stringify(invalid) === JSON.stringify(defaults),
			JSON.stringify(invalid),
		);
		check(
			"[guard-config-invalid] non-object block → defaults",
			JSON.stringify(resolveGuardConfig("on")) === JSON.stringify(defaults),
		);
	}

	// ── I1 nudge ──
	{
		const env = makeEnv();
		fire(env);
		const [message] = env.sent;
		check(
			"[guard-nudge-fires] one agent message (display, triggerTurn) and one UI notify at/over the threshold",
			env.sent.length === 1 &&
				env.notices.length === 1 &&
				message.message.customType === "handoff-guard" &&
				message.message.display === true &&
				message.options?.triggerTurn === true &&
				env.notices[0].level === "info" &&
				env.notices[0].text ===
					"Context ~130k tokens — handoff suggested (state wait)",
			JSON.stringify({ sent: env.sent, notices: env.notices }),
		);
		check(
			"[guard-nudge-fires] the entry is persisted first, then notify, then the message",
			JSON.stringify(env.order) ===
				JSON.stringify(["appendEntry", "notify", "sendMessage"]) &&
				env.appended[0].customType === "handoff-guard" &&
				env.appended[0].data.v === 1 &&
				env.appended[0].data.outcome === "nudged" &&
				env.appended[0].data.tokens === 130_000 &&
				typeof env.appended[0].data.at === "number",
			JSON.stringify({ order: env.order, appended: env.appended }),
		);
		const exact = makeEnv();
		exact.start();
		exact.turnEnd(40_000);
		exact.settle(100_000);
		check(
			"[guard-nudge-fires] exactly at the threshold nudges",
			exact.sent.length === 1,
		);
	}
	{
		const below = makeEnv();
		fire(below, 40_000, 99_999);
		check(
			"[guard-nudge-below] below the threshold → no message, no notify",
			below.sent.length === 0 &&
				below.notices.length === 0 &&
				below.appended.length === 0,
			JSON.stringify(below.sent),
		);
		const custom = makeEnv({ settings: { contextGuard: { tokens: 150_000 } } });
		fire(custom);
		check(
			"[guard-nudge-below] a configured higher threshold holds the default-passing context",
			custom.sent.length === 0,
		);
		const lower = makeEnv({ settings: { contextGuard: { tokens: 50_000 } } });
		fire(lower, 10_000, 60_000);
		check(
			"[guard-nudge-below] a configured lower threshold nudges",
			lower.sent.length === 1,
		);
	}
	{
		const unknown = makeEnv();
		fire(unknown, 40_000, null as any);
		check(
			"[guard-nudge-null] unknown tokens (null) → no message, no notify",
			unknown.sent.length === 0 && unknown.notices.length === 0,
		);
		const nanEnv = makeEnv();
		fire(nanEnv, 40_000, Number.NaN);
		check(
			"[guard-nudge-null] non-finite tokens → no nudge",
			nanEnv.sent.length === 0,
		);
		const noUsage = makeEnv();
		noUsage.ctx.getContextUsage = () => undefined;
		let usageThrew: unknown = null;
		try {
			noUsage.start();
			noUsage.turnEnd(40_000);
			noUsage.settle(130_000);
		} catch (e) {
			usageThrew = e;
		}
		check(
			"[guard-nudge-null] getContextUsage() undefined → no throw, nothing sent or notified",
			usageThrew === null &&
				noUsage.sent.length === 0 &&
				noUsage.notices.length === 0 &&
				noUsage.appended.length === 0,
			String(usageThrew),
		);
		const decision = decideNudge({
			config: resolveGuardConfig(undefined),
			roleState: { role: "lead", mode: "active", state: "wait" },
			hasUI: true,
			tokens: null,
			baseline: 40_000,
			alreadyNudged: false,
			continueStaged: false,
			commandRunning: false,
			continuePending: false,
			compacting: false,
			turnsSinceOrigin: null,
			streaming: false,
			openWork: 0,
		});
		check(
			"[guard-nudge-null] decideNudge with tokens null and a baseline → tokens-unknown",
			decision.nudge === false && decision.reason === "tokens-unknown",
			JSON.stringify(decision),
		);
	}

	// ── I3 once per session ──
	{
		const env = makeEnv();
		fire(env);
		env.settle(160_000);
		env.settle(190_000);
		check(
			"[guard-once-persist] later settles in the same session stay silent",
			env.sent.length === 1 && env.notices.length === 1,
			JSON.stringify(env.sent.length),
		);
	}
	{
		const guardEntry = {
			type: "custom",
			customType: "handoff-guard",
			data: { v: 1, outcome: "nudged", tokens: 130_000, at: 1 },
		};
		const reloaded = makeEnv({ entries: [guardEntry], branch: [guardEntry] });
		fire(reloaded);
		check(
			"[guard-once-reload] a reload/resume with the persisted entry stays silent",
			reloaded.sent.length === 0 && reloaded.notices.length === 0,
		);
		const branched = makeEnv({ entries: [guardEntry], branch: [] });
		fire(branched);
		check(
			"[guard-once-branch] the entry sits off the current branch (all entries hold it) → silent",
			branched.sent.length === 0 && branched.notices.length === 0,
		);
	}

	// ── I4 never mid-handoff ──
	{
		const staged = gate(
			(env) => env.emit("tui_filled_handoff", {}),
			(env) => env.emit("handoff_command_complete", { trigger: "continue" }),
		);
		const inCommand = gate(
			(env) => env.emit("handoff_command_start", { trigger: "handoff" }),
			(env) => env.emit("handoff_command_complete", { trigger: "handoff" }),
		);
		check(
			"[guard-mid-staged] no nudge while `continue` is staged; fires once the command completes",
			staged.heldBack && staged.firedAfter,
			JSON.stringify(staged),
		);
		check(
			"[guard-mid-staged] no nudge while a /handoff or /continue command runs",
			inCommand.heldBack && inCommand.firedAfter,
			JSON.stringify(inCommand),
		);
	}
	{
		const realNow = Date.now;
		let expired: { heldBack: boolean; firedAfter: boolean };
		let heldAtEdge = false;
		try {
			const base = realNow();
			let offset = 0;
			Date.now = () => base + offset;
			expired = gate(
				(env) => env.emit("tui_filled_handoff", {}),
				(env) => {
					offset = 179_999;
					env.settle(130_000);
					heldAtEdge = env.sent.length === 0 && env.notices.length === 0;
					offset = 180_001;
				},
			);
		} finally {
			Date.now = realNow;
		}
		check(
			"[guard-mid-staged] a staged `continue` that never completes still holds at 179.999 s and stops holding after 180 s",
			expired.heldBack && heldAtEdge && expired.firedAfter,
			JSON.stringify({ ...expired, heldAtEdge }),
		);
	}
	{
		const pending = gate(
			(env) => {
				env.editorText = "  /continue";
			},
			(env) => {
				env.editorText = "";
			},
		);
		check(
			"[guard-mid-pending] no nudge while the editor holds /continue (leading blanks ignored)",
			pending.heldBack && pending.firedAfter,
			JSON.stringify(pending),
		);
		const other = makeEnv();
		other.editorText = "some draft";
		fire(other);
		check(
			"[guard-mid-pending] an unrelated editor draft does not block",
			other.sent.length === 1,
		);
		const throwing = makeEnv();
		throwing.ctx.ui.getEditorText = () => {
			throw new Error("no editor");
		};
		fire(throwing);
		check(
			"[guard-mid-pending] an unreadable editor does not block",
			throwing.sent.length === 1,
		);
	}
	{
		const compacting = gate(
			(env) => env.run("session_before_compact"),
			(env) => {
				env.run("session_compact");
				// compaction resets the baseline; the next read re-baselines
				env.turnEnd(40_000);
			},
		);
		const failed = gate(
			(env) => env.run("session_before_compact"),
			(env) => env.run("session_compact_failed"),
		);
		check(
			"[guard-mid-compact] no nudge while compaction runs; fires once context grows past the fresh baseline taken after session_compact",
			compacting.heldBack && compacting.firedAfter,
			JSON.stringify(compacting),
		);
		check(
			"[guard-mid-compact] session_compact_failed ends the hold",
			failed.heldBack && failed.firedAfter,
			JSON.stringify(failed),
		);
		const realNow = Date.now;
		let stale: { heldBack: boolean; firedAfter: boolean };
		try {
			const base = realNow();
			let offset = 0;
			Date.now = () => base + offset;
			stale = gate(
				(env) => env.run("session_before_compact"),
				() => {
					offset = 300_001;
				},
			);
		} finally {
			Date.now = realNow;
		}
		check(
			"[guard-mid-compact] a compaction with no completion event stops holding after 5 minutes",
			stale.heldBack && stale.firedAfter,
			JSON.stringify(stale),
		);
	}
	{
		const notIdle = gate(
			(env) => {
				env.idle = false;
			},
			(env) => {
				env.idle = true;
			},
		);
		const queued = gate(
			(env) => {
				env.pending = true;
			},
			(env) => {
				env.pending = false;
			},
		);
		check(
			"[guard-mid-stream] no nudge while the agent is not idle",
			notIdle.heldBack && notIdle.firedAfter,
			JSON.stringify(notIdle),
		);
		check(
			"[guard-mid-stream] no nudge while messages are queued",
			queued.heldBack && queued.firedAfter,
			JSON.stringify(queued),
		);
	}

	// ── I5 off conditions (each differs from the firing setup in one factor) ──
	{
		const worker = makeEnv({
			session: { role: "worker", state: "wait", mode: "active" },
		});
		fire(worker);
		check(
			"[guard-off-role] role outside {manager, lead} → silent",
			worker.sent.length === 0 && worker.notices.length === 0,
		);
		const team = makeEnv({
			session: { role: "team", state: "wait", mode: "active" },
		});
		fire(team);
		check(
			"[guard-off-role] role team → silent",
			team.sent.length === 0 && team.notices.length === 0,
		);
		const manager = makeEnv({
			session: { role: "manager", state: "wait", mode: "active" },
		});
		fire(manager);
		check(
			"[guard-off-role] manager is a guarded role",
			manager.sent.length === 1,
		);
	}
	{
		const dormant = makeEnv({
			session: { role: "lead", state: "wait", mode: "dormant" },
		});
		fire(dormant);
		check(
			"[guard-off-mode] mode not active → silent",
			dormant.sent.length === 0 && dormant.notices.length === 0,
		);
		const noState = makeEnv();
		noState.start();
		noState.emit(STATE, { v: 1, role: "lead", state: null, mode: "active" });
		noState.turnEnd(40_000);
		noState.settle(130_000);
		check(
			"[guard-off-mode] active mode without a state name → silent",
			noState.sent.length === 0,
		);
		const emptyState = makeEnv({ session: null });
		emptyState.start();
		emptyState.emit(STATE, {
			v: 1,
			role: "lead",
			state: "",
			mode: "active",
		});
		emptyState.turnEnd(40_000);
		emptyState.settle(130_000);
		check(
			"[guard-off-mode] active mode with an empty state name → silent",
			emptyState.sent.length === 0 && emptyState.notices.length === 0,
		);
	}
	{
		const silent = makeEnv({ session: null });
		fire(silent);
		check(
			"[guard-off-norole] no role ever emitted → silent",
			silent.sent.length === 0 && silent.notices.length === 0,
		);
		const nullRole = makeEnv();
		nullRole.start();
		nullRole.emit(ROLE, { v: 1, role: null, source: "none" });
		nullRole.turnEnd(40_000);
		nullRole.settle(130_000);
		check(
			"[guard-off-norole] a null role clears the role → silent",
			nullRole.sent.length === 0,
		);
		const badVersion = makeEnv({ session: null });
		badVersion.start();
		badVersion.emit(ROLE, { v: 2, role: "lead", source: "detected" });
		badVersion.emit(STATE, { v: 2, role: "lead", state: "wait", mode: "active" });
		badVersion.emit(ROLE, { v: 1, role: 7 });
		badVersion.turnEnd(40_000);
		badVersion.settle(130_000);
		check(
			"[guard-off-norole] payloads with v ≠ 1 or a non-string role are ignored",
			badVersion.sent.length === 0,
		);
	}
	{
		const previous = process.env.PI_SUBAGENT_CHILD;
		process.env.PI_SUBAGENT_CHILD = "1";
		let child: Env;
		try {
			child = makeEnv();
		} finally {
			if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
			else process.env.PI_SUBAGENT_CHILD = previous;
		}
		fire(child);
		check(
			"[guard-off-child] PI_SUBAGENT_CHILD set → nothing registered, nothing sent",
			child.hooks.size === 0 &&
				child.busHandlers.size === 0 &&
				child.sent.length === 0,
			JSON.stringify([...child.hooks.keys()]),
		);
	}
	{
		const headless = makeEnv({ hasUI: false });
		fire(headless);
		check(
			"[guard-off-noui] ctx.hasUI false → silent",
			headless.sent.length === 0 && headless.notices.length === 0,
		);
	}
	{
		const disabled = makeEnv({ settings: { contextGuard: { enabled: false } } });
		fire(disabled);
		check(
			"[guard-off-disabled] enabled:false → nothing registered, nothing sent",
			disabled.hooks.size === 0 &&
				disabled.busHandlers.size === 0 &&
				disabled.sent.length === 0,
		);
	}

	// ── I5 role intake ──
	{
		const env = makeEnv();
		env.start();
		check(
			"[guard-on-query] session_start asks session-states for its role (v:1)",
			env.emitted.some((e) => e.ch === QUERY && e.payload?.v === 1),
			JSON.stringify(env.emitted.map((e) => e.ch)),
		);
		env.turnEnd(40_000);
		env.settle(130_000);
		check(
			"[guard-on-query] the answer to the query turns the guard on",
			env.sent.length === 1,
		);
	}
	{
		const env = makeEnv({
			session: { role: "lead", state: "wait", mode: "dormant" },
		});
		env.start();
		env.emit(STATE, { v: 1, role: "lead", state: "build", mode: "active" });
		env.turnEnd(40_000);
		env.settle(130_000);
		check(
			"[guard-on-state] a later state transition to active turns the guard on, with the new state",
			env.sent.length === 1 &&
				env.notices[0].text.endsWith("(state build)") &&
				env.sent[0].message.content.includes("`build`"),
			JSON.stringify(env.notices),
		);
		const roleSwitch = makeEnv({
			session: { role: "worker", state: "wait", mode: "active" },
		});
		roleSwitch.start();
		roleSwitch.emit(ROLE, { v: 1, role: "manager", source: "detected" });
		roleSwitch.turnEnd(40_000);
		roleSwitch.settle(130_000);
		check(
			"[guard-on-state] a later role event switches the role",
			roleSwitch.sent.length === 1,
		);
	}
	{
		const lead = roleEntry("lead");
		const transition = WAIT_TRANSITION;
		const resumed = makeEnv({
			session: null,
			branch: [lead, transition],
		});
		fire(resumed);
		check(
			"[guard-on-entry] resume: the role entry plus replayed transition turn the guard on, no emit needed",
			resumed.sent.length === 1 &&
				resumed.notices[0].text.endsWith("(state wait)"),
			JSON.stringify(resumed.notices),
		);
		const roleOnly = makeEnv({ session: null, branch: [lead] });
		fire(roleOnly);
		check(
			"[guard-on-entry] a role entry without a state stays off",
			roleOnly.sent.length === 0,
		);
		const laterEmit = makeEnv({
			session: { role: "team", state: "wait", mode: "active" },
			branch: [lead, transition],
		});
		fire(laterEmit);
		check(
			"[guard-on-entry] a later bus answer (role team) overrides the branch's lead entry → silent",
			laterEmit.sent.length === 0 && laterEmit.notices.length === 0,
		);
		const newestLead = makeEnv({
			session: null,
			branch: [roleEntry("team"), lead, transition],
		});
		fire(newestLead);
		check(
			"[guard-on-entry] the newest role entry wins: team then lead → nudge",
			newestLead.sent.length === 1,
		);
		const newestTeam = makeEnv({
			session: null,
			branch: [lead, roleEntry("team"), transition],
		});
		fire(newestTeam);
		check(
			"[guard-on-entry] the newest role entry wins: lead then team → silent",
			newestTeam.sent.length === 0 && newestTeam.notices.length === 0,
		);
	}

	// ── I6 carry stays whole with a role entry ──
	{
		const lead = roleEntry("lead");
		const transition = WAIT_TRANSITION;
		const replay = replaySessionStates([lead, transition]);
		check(
			"[guard-role-entry-replay] a session-states:role entry plus a transition replays ok, same state",
			replay.kind === "ok" &&
				replay.state.mode === "active" &&
				replay.state.current === "wait",
			JSON.stringify(replay),
		);
		check(
			"[guard-role-entry-replay] a role entry alone is not counted",
			replaySessionStates([lead]).kind === "absent",
		);
		const drift = replaySessionStates([
			{ type: "custom", customType: "session-states:other", data: { v: 1 } },
		]);
		check(
			"[guard-role-entry-replay] other kind-less session-states entries still drift",
			drift.kind === "drift",
		);
	}

	// ── I5 why-off status ──
	{
		const env = makeEnv({
			session: { role: "lead", state: "wait", mode: "dormant" },
		});
		env.start();
		const texts = env.statuses
			.filter((s) => s.key === "handoff-guard")
			.map((s) => s.text);
		check(
			"[guard-why-status] a lead with the guard off gets a status naming role and mode",
			texts.includes("guard off — role lead, mode dormant"),
			JSON.stringify(texts),
		);
		env.emit(STATE, { v: 1, role: "lead", state: "wait", mode: "active" });
		check(
			"[guard-why-status] the status clears once the guard is on",
			env.statuses.at(-1)?.key === "handoff-guard" &&
				env.statuses.at(-1)?.text === undefined,
			JSON.stringify(env.statuses),
		);
		const headless = makeEnv({ hasUI: false });
		headless.start();
		check(
			"[guard-why-status] without a UI the guard is off and the status says so",
			headless.statuses.some((s) => s.text === "guard off — role lead, no UI"),
			JSON.stringify(headless.statuses),
		);
		const noState = makeEnv({ session: null });
		noState.start();
		noState.emit(STATE, { v: 1, role: "lead", state: "", mode: "active" });
		check(
			"[guard-why-status] active mode with an empty state names the missing state",
			noState.statuses.at(-1)?.text ===
				"guard off — role lead, mode active, no state",
			JSON.stringify(noState.statuses),
		);
		const nullState = makeEnv({ session: null });
		nullState.start();
		nullState.emit(STATE, { v: 1, role: "lead", state: null, mode: "active" });
		check(
			"[guard-why-status] active mode with a null state names the missing state",
			nullState.statuses.at(-1)?.text ===
				"guard off — role lead, mode active, no state",
			JSON.stringify(nullState.statuses),
		);
		const fromEntry = makeEnv({
			session: null,
			branch: [roleEntry("lead")],
		});
		fromEntry.start();
		check(
			"[guard-why-status] a resume seeded only from the role entry (no transitions, no bus answer) shows mode unknown",
			fromEntry.statuses.at(-1)?.text === "guard off — role lead, mode unknown",
			JSON.stringify(fromEntry.statuses),
		);
		const entryHeadless = makeEnv({
			session: null,
			branch: [roleEntry("lead"), WAIT_TRANSITION],
			hasUI: false,
		});
		entryHeadless.start();
		check(
			"[guard-why-status] a resume with replayed active state but no UI says no UI",
			entryHeadless.statuses.at(-1)?.text === "guard off — role lead, no UI",
			JSON.stringify(entryHeadless.statuses),
		);
	}
	{
		const none = makeEnv({ session: null });
		none.start();
		check(
			"[guard-why-norole] no role → no status call at all",
			none.statuses.length === 0,
			JSON.stringify(none.statuses),
		);
		const worker = makeEnv({
			session: { role: "worker", state: "wait", mode: "active" },
		});
		worker.start();
		check(
			"[guard-why-norole] another role never shows an off reason",
			worker.statuses.every((s) => s.text === undefined),
			JSON.stringify(worker.statuses),
		);
	}

	// ── D8 growth ──
	{
		const near = makeEnv();
		fire(near, 95_000, 105_000);
		check(
			"[guard-growth-wait] a session near the threshold waits for baseline + margin",
			near.sent.length === 0 && near.notices.length === 0,
		);
		const firstRead = makeEnv();
		firstRead.start();
		firstRead.settle(130_000);
		firstRead.settle(130_000);
		check(
			"[guard-growth-wait] the read that sets the baseline never nudges",
			firstRead.sent.length === 0,
			JSON.stringify(firstRead.sent.length),
		);
		const zeroMargin = makeEnv({ settings: { contextGuard: { growthMargin: 0 } } });
		zeroMargin.start();
		zeroMargin.settle(130_000);
		check(
			"[guard-growth-wait] with no margin the first read still only sets the baseline",
			zeroMargin.sent.length === 0,
		);
		const unknownFirst = makeEnv();
		unknownFirst.start();
		unknownFirst.turnEnd(null);
		unknownFirst.settle(130_000);
		check(
			"[guard-growth-wait] an unknown read does not set the baseline",
			unknownFirst.sent.length === 0,
		);
	}
	{
		const grown = makeEnv();
		fire(grown, 95_000, 115_000);
		check(
			"[guard-growth-fire] baseline + margin reached → nudge",
			grown.sent.length === 1,
		);
		const noMargin = makeEnv({ settings: { contextGuard: { growthMargin: 0 } } });
		fire(noMargin, 130_000, 130_000);
		check(
			"[guard-growth-fire] growthMargin 0 nudges at the threshold without growth",
			noMargin.sent.length === 1,
		);
		const rolling = makeEnv();
		rolling.start();
		rolling.turnEnd(40_000);
		rolling.turnEnd(125_000);
		rolling.settle(130_000);
		check(
			"[guard-growth-fire] the baseline stays at the first read (not rolling): exactly one nudge",
			rolling.sent.length === 1 && rolling.appended.length === 1,
			JSON.stringify(rolling.sent.length),
		);
		const compacted = makeEnv();
		compacted.start();
		compacted.turnEnd(160_000);
		compacted.run("session_compact");
		compacted.turnEnd(40_000);
		compacted.settle(120_000);
		check(
			"[guard-growth-fire] session_compact re-baselines: a resumed large session that compacts then grows nudges once",
			compacted.sent.length === 1,
			JSON.stringify(compacted.sent.length),
		);
		const reset = makeEnv();
		reset.start();
		reset.turnEnd(95_000);
		reset.start();
		reset.settle(115_000);
		check(
			"[guard-growth-fire] session_start re-baselines (the read after it never nudges)",
			reset.sent.length === 0,
		);
	}

	// ── W3 cooldown ──
	{
		const origin = {
			type: "message",
			message: { role: "custom", customType: "handoff-origin" },
		};
		const assistant = { type: "message", message: { role: "assistant" } };
		const userMsg = { type: "message", message: { role: "user" } };
		const sessionInfo = { type: "session_info", name: "handed off" };
		const toolResult = { type: "message", message: { role: "toolResult" } };
		const customMsg = {
			type: "message",
			message: { role: "custom", customType: "other" },
		};
		const roleCustom = roleEntry("lead");
		/** A realistic handed-off branch: info before origin, noise between assistant turns. */
		const branchOf = (turns: number) => [
			sessionInfo,
			origin,
			roleCustom,
			WAIT_TRANSITION,
			userMsg,
			...Array.from({ length: turns }, () => [assistant, toolResult, customMsg]).flat(),
		];
		const noMessage = (env: Env) =>
			env.sent.length === 0 &&
			env.appended.length === 1 &&
			env.appended[0].data.outcome === "cooldown";

		const env = makeEnv({ branch: branchOf(3) });
		fire(env);
		check(
			"[guard-cool-notify] origin + 3 assistant messages → one notify, no message, one cooldown entry",
			env.notices.length === 1 &&
				env.notices[0].text ===
					"Context is high, but this session was just handed off — no handoff suggested." &&
				env.notices[0].level === "info" &&
				noMessage(env) &&
				env.appended[0].customType === "handoff-guard" &&
				env.appended[0].data.v === 1 &&
				env.appended[0].data.tokens === 130_000 &&
				JSON.stringify(env.order) === JSON.stringify(["appendEntry", "notify"]),
			JSON.stringify({ n: env.notices, a: env.appended, s: env.sent, o: env.order }),
		);
		env.settle(160_000);
		env.settle(190_000);
		check(
			"[guard-cool-once] a second settle does nothing",
			env.notices.length === 1 && env.appended.length === 1 && env.sent.length === 0,
		);

		const reloaded = makeEnv({ branch: branchOf(3) });
		fire(reloaded);
		const cooled = {
			type: "custom",
			customType: "handoff-guard",
			data: { v: 1, outcome: "cooldown", tokens: 130_000, at: 1 },
		};
		const silent = makeEnv({
			branch: [...branchOf(3), cooled],
			entries: [cooled],
		});
		fire(silent);
		check(
			"[guard-cool-reload] a fresh registration over origin + 3 assistant messages cools down; over the cooldown entry it is silent",
			reloaded.notices.length === 1 &&
				noMessage(reloaded) &&
				silent.notices.length === 0 &&
				silent.sent.length === 0 &&
				silent.appended.length === 0,
		);

		const grown = makeEnv({
			branch: [...branchOf(3), cooled],
			entries: [cooled],
		});
		grown.start();
		grown.turnEnd(40_000);
		grown.settle(300_000);
		check(
			"[guard-cool-grow-reload] after the cooldown a fresh registration grown past threshold + margin → no notify, no message, no entry",
			grown.notices.length === 0 &&
				grown.sent.length === 0 &&
				grown.appended.length === 0,
		);

		const ten = makeEnv({ branch: branchOf(10) });
		fire(ten);
		const nine = makeEnv({ branch: branchOf(9) });
		fire(nine);
		check(
			"[guard-cool-after] default cooldownTurns 10: 10 assistant messages → normal nudge, 9 → cooldown",
			ten.sent.length === 1 &&
				ten.appended[0].data.outcome === "nudged" &&
				noMessage(nine) &&
				nine.notices.length === 1,
			JSON.stringify({ ten: ten.appended, nine: nine.appended }),
		);

		// cooldown sits after every other gate: nothing is written until a real would-nudge
		const quiet = (e: Env) =>
			e.appended.length === 0 && e.notices.length === 0 && e.sent.length === 0;
		const below = makeEnv({ branch: branchOf(3) });
		below.start();
		below.turnEnd(40_000);
		below.settle(90_000);
		const noGrowth = makeEnv({ branch: branchOf(3) });
		noGrowth.start();
		noGrowth.turnEnd(95_000);
		noGrowth.settle(105_000);
		const notIdle = makeEnv({ branch: branchOf(3) });
		notIdle.start();
		notIdle.turnEnd(40_000);
		notIdle.idle = false;
		notIdle.settle(130_000);
		const heldNotIdle = quiet(notIdle);
		notIdle.idle = true;
		notIdle.settle(130_000);
		const staged = makeEnv({ branch: branchOf(3) });
		staged.start();
		staged.turnEnd(40_000);
		staged.emit("tui_filled_handoff", {});
		staged.settle(130_000);
		const heldStaged = quiet(staged);
		staged.emit("handoff_command_complete", { trigger: "continue" });
		staged.settle(130_000);
		const midHandoff = makeEnv({ branch: branchOf(3) });
		midHandoff.start();
		midHandoff.turnEnd(40_000);
		midHandoff.emit("handoff_command_start", { trigger: "handoff" });
		midHandoff.settle(130_000);
		const heldMid = quiet(midHandoff);
		midHandoff.emit("handoff_command_complete", { trigger: "handoff" });
		midHandoff.settle(130_000);
		check(
			"[guard-cool-gated] a handed-off branch writes nothing below threshold, without growth, or while a gate holds; released → exactly one cooldown entry",
			quiet(below) &&
				quiet(noGrowth) &&
				heldNotIdle &&
				heldStaged &&
				heldMid &&
				[notIdle, staged, midHandoff].every(
					(e) =>
						e.appended.length === 1 &&
						e.appended[0].data.outcome === "cooldown" &&
						e.notices.length === 1 &&
						e.sent.length === 0,
				),
			JSON.stringify({
				below: below.appended,
				noGrowth: noGrowth.appended,
				notIdle: notIdle.appended,
				staged: staged.appended,
				midHandoff: midHandoff.appended,
			}),
		);

		const openRun = makeEnv({ branch: branchOf(3) });
		openRun.start();
		openRun.turnEnd(40_000);
		openRun.emit("subagent:async-started", { id: "r1" });
		openRun.settle(130_000);
		const heldOpenRun = quiet(openRun);
		openRun.emit("subagent:async-complete", { runId: "r1" });
		openRun.settle(130_000);
		check(
			"[guard-cool-gated] an open async run holds the cooldown; its complete → exactly one cooldown entry",
			heldOpenRun &&
				openRun.appended.length === 1 &&
				openRun.appended[0].data.outcome === "cooldown" &&
				openRun.notices.length === 1 &&
				openRun.sent.length === 0,
			JSON.stringify(openRun.appended),
		);

		const settings = (cooldownTurns: number) => ({
			contextGuard: { cooldownTurns },
		});
		const three3 = makeEnv({ branch: branchOf(3), settings: settings(3) });
		fire(three3);
		const two3 = makeEnv({ branch: branchOf(2), settings: settings(3) });
		fire(two3);
		const zero = makeEnv({ branch: branchOf(0), settings: settings(0) });
		fire(zero);
		check(
			"[guard-cool-config] cooldownTurns from settings: 3 → 3 turns nudges, 2 cools down; 0 → 0 turns nudges",
			three3.sent.length === 1 &&
				three3.appended[0].data.outcome === "nudged" &&
				noMessage(two3) &&
				zero.sent.length === 1 &&
				zero.appended[0].data.outcome === "nudged",
			JSON.stringify({ a: three3.appended, b: two3.appended, c: zero.appended }),
		);

		const { turnsSinceOrigin } = guardDomain;
		const origin2 = origin;
		check(
			"[guard-cool-count] turnsSinceOrigin counts assistant messages after the first origin; null without one",
			turnsSinceOrigin([assistant, assistant, origin, assistant]) === 1 &&
				turnsSinceOrigin([origin, assistant, origin2, assistant]) === 2 &&
				turnsSinceOrigin([assistant, userMsg]) === null &&
				turnsSinceOrigin([]) === null &&
				turnsSinceOrigin([
					{ type: "custom", customType: "handoff-origin", data: {} },
					assistant,
				]) === null,
		);
	}

	// ── I6 text ──
	{
		const expected =
			"Context is at about 130k tokens — time to hand off. You are idle in state `wait`. Do this now:\n" +
			"1. Load the pi-handoff skill.\n" +
			"2. Write the handoff document and call the `continue` tool without `nextState`, so the new session keeps `wait`.\n" +
			"3. Make `## Next Task` exactly the next line, copied verbatim, with no other steps added:\n" +
			"Re-enter `wait` and WAIT. Do not re-dispatch work already in flight; the ledger/epic is the source of truth. " +
			"Until the user or an intercom message gives new work, make no tool calls except reading files: no bash, edit, write, state_check or state_transition. " +
			"If a session-states reminder lists unmet items, reply that you are waiting and change nothing.\n" +
			"Then stop.";
		const env = makeEnv();
		fire(env);
		check(
			"[guard-msg-text] the delivered message is the exact nudge text",
			env.sent[0]?.message.content === expected,
			JSON.stringify(env.sent[0]?.message.content),
		);
		check(
			"[guard-msg-text] buildNudgeMessage rounds to k tokens and names the state",
			buildNudgeMessage(100_499, "build").includes("about 100k tokens") &&
				buildNudgeMessage(100_500, "build").includes("about 101k tokens") &&
				buildNudgeMessage(1, "build").includes("`build`"),
		);
	}

	// ── W2 idle sources ──
	{
		const JOB_KEY = Symbol.for("pi-background-job.runtime");
		const globals = globalThis as Record<symbol, unknown>;
		const savedRuntime = globals[JOB_KEY];
		const SUB_STARTED = "subagent:async-started";
		const SUB_COMPLETE = "subagent:async-complete";

		/** Fresh env past its baseline read; the job global is set (or deleted) first. */
		function armed(runtime?: unknown) {
			if (runtime === undefined) delete globals[JOB_KEY];
			else globals[JOB_KEY] = runtime;
			const env = makeEnv();
			env.start();
			env.turnEnd(40_000);
			return env;
		}
		const jobEntry = (over: Record<string, unknown> = {}, top = {}) => ({
			job: {
				name: "j",
				command: "sleep 99",
				pid: 1,
				pgid: 1,
				log: "/dev/null",
				cwd: "/",
				ownerPid: 2,
				startedAt: 0,
				watch: "lines",
				sessionId: "S1",
				...over,
			},
			events: 0,
			exited: false,
			...top,
		});
		const liveOf = (entry: unknown) => ({ live: new Map([[1, entry]]) });
		const quiet = (env: Env) => env.sent.length === 0 && env.notices.length === 0;
		const attempt = (fn: () => void): unknown => {
			try {
				fn();
				return null;
			} catch (e) {
				return e;
			}
		};

		try {
			{
				const env = armed();
				env.emit(SUB_STARTED, {
					id: "r1",
					mode: "single",
					sessionId: "some-other-format-id",
				});
				env.settle(130_000);
				const held = quiet(env);
				env.emit(SUB_COMPLETE, { runId: "r1" });
				env.settle(130_000);
				check(
					"[guard-sub-hold] an open async run holds the nudge; its complete releases it",
					held && env.sent.length === 1,
					JSON.stringify({ held, sent: env.sent.length }),
				);
			}
			{
				const env = armed();
				for (const id of ["r1", "r2", "r3", "r4"])
					env.emit(SUB_STARTED, { id, mode: "single" });
				env.settle(130_000);
				const held = quiet(env);
				env.emit(SUB_COMPLETE, { runId: "r1", success: false });
				env.emit(SUB_COMPLETE, { runId: "r2", interrupted: true });
				env.settle(130_000);
				const partial = quiet(env);
				env.emit(SUB_COMPLETE, { id: "r3", runId: "r3", state: "failed" });
				env.settle(130_000);
				const stillR4 = quiet(env);
				env.emit(SUB_COMPLETE, { id: "other", runId: "r4" });
				env.settle(130_000);
				check(
					"[guard-sub-fail] failed and interrupted completes release their runs; runId wins over id",
					held && partial && stillR4 && env.sent.length === 1,
					JSON.stringify({ held, partial, sent: env.sent.length }),
				);
			}
			{
				delete globals[JOB_KEY];
				const entries: any[] = [];
				const first = makeEnv({ entries });
				first.start();
				first.turnEnd(40_000);
				first.emit(SUB_STARTED, { id: "r1" });
				first.settle(130_000);
				const held = quiet(first);
				first.run("session_shutdown", { reason: "reload" });
				const second = makeEnv({ entries });
				second.start();
				second.turnEnd(40_000);
				second.settle(130_000);
				check(
					"[guard-sub-reload] a re-registered guard starts with no open runs and nudges",
					held && second.sent.length === 1,
					JSON.stringify({ held, sent: second.sent.length }),
				);
			}
			{
				const env = armed();
				env.emit(SUB_STARTED, { id: "w1", mode: "workflow" });
				env.settle(130_000);
				const threw = attempt(() =>
					env.emit(SUB_COMPLETE, { id: "w1", runId: "w1", mode: "workflow" }),
				);
				check(
					"[guard-sub-workflow] a workflow coordinator does not hold; its complete throws nothing",
					threw === null && env.sent.length === 1,
					String(threw),
				);
			}
			{
				const env = armed();
				const threw = attempt(() => {
					env.emit(SUB_STARTED, null);
					env.emit(SUB_STARTED, {});
					env.emit(SUB_STARTED, { id: 5 });
					env.emit(SUB_STARTED, { mode: "workflow" });
				});
				env.settle(130_000);
				check(
					"[guard-sub-unknown] malformed starts throw nothing and hold nothing",
					threw === null && env.sent.length === 1,
					String(threw),
				);
			}
			{
				const env = armed();
				const threw = attempt(() => {
					env.emit(SUB_COMPLETE, { runId: "nope" });
					env.emit(SUB_COMPLETE, {});
					env.emit(SUB_COMPLETE, { runId: 5 });
					env.emit(SUB_COMPLETE, null);
				});
				env.emit(SUB_STARTED, { id: "r2" });
				env.settle(130_000);
				const held = quiet(env);
				env.emit(SUB_COMPLETE, { runId: "r2" });
				env.settle(130_000);
				check(
					"[guard-sub-unknown] unknown or malformed completes are ignored; a later run holds and releases",
					threw === null && held && env.sent.length === 1,
					String(threw),
				);
			}
			{
				const env = armed(liveOf(jobEntry()));
				env.settle(130_000);
				const held = quiet(env);
				globals[JOB_KEY] = { live: new Map() };
				env.settle(130_000);
				check(
					"[guard-job-hold] a live job of this session holds the nudge",
					held && env.sent.length === 1,
					JSON.stringify({ held, sent: env.sent.length }),
				);
			}
			{
				const env = armed(liveOf(jobEntry({ sessionId: "S2" })));
				env.settle(130_000);
				check(
					"[guard-job-other] a job of another session does not hold",
					env.sent.length === 1,
				);
			}
			{
				const env = armed(liveOf(jobEntry({}, { exited: true })));
				env.settle(130_000);
				check(
					"[guard-job-exited] an exited job does not hold",
					env.sent.length === 1,
				);
			}
			{
				const noSession = jobEntry();
				delete (noSession.job as Record<string, unknown>).sessionId;
				const env = armed(liveOf(noSession));
				env.settle(130_000);
				check(
					"[guard-job-other] a job without a sessionId does not hold",
					env.sent.length === 1,
				);
			}
			{
				const env = armed(
					liveOf(jobEntry({ command: "node watch-downstream --lead x" })),
				);
				env.settle(130_000);
				check(
					"[guard-job-watcher] a watch-downstream job does not hold",
					env.sent.length === 1,
				);
				const mixed = armed({
					live: new Map([
						[1, jobEntry({ command: "node watch-downstream --lead x" })],
						[2, jobEntry({ pid: 2 })],
					]),
				});
				mixed.settle(130_000);
				check(
					"[guard-job-watcher] a watcher job beside a normal job of this session still holds",
					quiet(mixed),
				);
			}
			{
				globals[JOB_KEY] = liveOf(
					jobEntry({ command: "node watch-downstream --lead x" }),
				);
				const env = makeEnv({
					session: { role: "manager", state: "wait", mode: "active" },
				});
				env.start();
				env.turnEnd(40_000);
				env.emit("subagent:jobs-changed", { version: 1 });
				env.settle(130_000);
				check(
					"[guard-watcher-inproc] a manager with only a watcher job and non-start subagent bus noise nudges once",
					env.sent.length === 1 && env.appended.length === 1,
					JSON.stringify(env.sent.length),
				);
			}
			{
				const shapes: Array<[string, unknown]> = [
					["no global", undefined],
					["empty object", {}],
					["live a plain object", { live: { 1: jobEntry() } }],
					["entry without job", liveOf({ events: 0, exited: false })],
					["null entry", liveOf(null)],
				];
				const bad = shapes.filter(([, runtime]) => {
					const env = armed(runtime);
					env.settle(130_000);
					return env.sent.length !== 1;
				});
				check(
					"[guard-job-unknown] an absent or unrecognised job map counts 0",
					bad.length === 0,
					JSON.stringify(bad.map(([name]) => name)),
				);
			}
			{
				const env = armed();
				const intercom = [...env.busHandlers.keys()].filter(
					(ch) => ch.startsWith("intercom") || ch.startsWith("pi-intercom"),
				);
				env.emit("pi-intercom:detach-request", {});
				env.emit("intercom:session-identity", {});
				env.settle(130_000);
				check(
					"[guard-intercom-idle] no intercom channel is subscribed; the guard nudges",
					intercom.length === 0 && env.sent.length === 1,
					JSON.stringify(intercom),
				);
			}
		} finally {
			if (savedRuntime === undefined) delete globals[JOB_KEY];
			else globals[JOB_KEY] = savedRuntime;
		}
	}

	// ── lifecycle ──
	{
		const env = makeEnv();
		env.start();
		let threw: unknown = null;
		try {
			for (const handler of env.hooks.get("session_shutdown") ?? [])
				handler({ type: "session_shutdown", reason: "quit" }, {});
		} catch (e) {
			threw = e;
		}
		check(
			"[guard-shutdown] session_shutdown never touches ctx and drops the bus listeners",
			threw === null &&
				[...env.busHandlers.values()].every((handlers) => handlers.length === 0),
			String(threw),
		);
		env.start();
		env.turnEnd(40_000);
		env.settle(130_000);
		check(
			"[guard-shutdown] a session_start after shutdown re-subscribes",
			env.sent.length === 1,
		);
		const voidBus = makeEnv({ busReturnsVoid: true });
		let voidThrew: unknown = null;
		try {
			voidBus.start();
			for (const handler of voidBus.hooks.get("session_shutdown") ?? [])
				handler({ type: "session_shutdown", reason: "reload" }, {});
		} catch (e) {
			voidThrew = e;
		}
		check(
			"[guard-shutdown] a bus whose `on` returns no unsubscribe is tolerated",
			voidThrew === null,
			String(voidThrew),
		);
	}
	{
		const env = makeEnv();
		env.start();
		env.ctx.ui.setStatus = () => {
			throw new Error("stale ctx");
		};
		let threw: unknown = null;
		try {
			env.emit(STATE, { v: 1, role: "lead", state: "wait", mode: "dormant" });
		} catch (e) {
			threw = e;
		}
		check(
			"[guard-stale-ctx] a bus event after the session ctx went stale does not throw",
			threw === null,
			String(threw),
		);
	}
}
