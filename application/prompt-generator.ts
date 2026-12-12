/**
 * Prompt generation application service.
 *
 * Builds the system prompt and user payload, resolves the generation model,
 * and drives the LLM adapter inside the custom loader UI.
 */

import type { Api, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import type {
	ExtensionCommandContext,
	ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import type {
	ContextUsage,
	DocumentFile,
	GitContext,
	HandoffPromptResult,
	HandoffSettings,
} from "../domain/types";
import { generateWithModel } from "../infrastructure/llm-client";
import { HandoffLoader } from "../ui/handoff-loader";
import {
	HANDOFF_CRITICAL_RULES,
	HANDOFF_OUTPUT_TEMPLATE,
	handoffGoalBlock,
} from "../domain/handoff-template";
import { renderSessionStateBlock } from "../domain/session-state-carry";
import type { CarryPlan } from "../domain/session-state-carry";

/**
 * Match a model reference against the available models.
 *
 * Supports canonical `provider/modelId` references, explicit provider/model
 * splits, and bare model ids (only when unambiguous).
 */
function findExactModelReferenceMatch(
	modelReference: string,
	availableModels: Model<Api>[],
): Model<Api> | undefined {
	const trimmed = modelReference.trim();
	if (!trimmed) return undefined;

	const normalized = trimmed.toLowerCase();

	// Canonical provider/modelId reference, e.g. "deepseek/deepseek-v4-flash".
	const canonical = availableModels.find(
		(m) => `${m.provider}/${m.id}`.toLowerCase() === normalized,
	);
	if (canonical) return canonical;

	// Explicit provider/model split.
	const slashIndex = trimmed.indexOf("/");
	if (slashIndex !== -1) {
		const provider = trimmed.substring(0, slashIndex).trim();
		const modelId = trimmed.substring(slashIndex + 1).trim();
		if (provider && modelId) {
			const match = availableModels.find(
				(m) =>
					m.provider.toLowerCase() === provider.toLowerCase() &&
					m.id.toLowerCase() === modelId.toLowerCase(),
			);
			if (match) return match;
		}
	}

	// Bare model id — only accept if unambiguous.
	const idMatches = availableModels.filter(
		(m) => m.id.toLowerCase() === normalized,
	);
	return idMatches.length === 1 ? idMatches[0] : undefined;
}

/**
 * Resolve the handoff generation model from settings, falling back to the active
 * model if the configured model is not available. Also returns the configured
 * thinking/effort level to use for generation.
 */
function resolveHandoffModel(
	activeModel: Model<Api>,
	registry: ModelRegistry,
	settings: HandoffSettings | null,
): { model: Model<Api>; effort: ThinkingLevel | undefined } {
	const effort = settings?.effort;

	// Preferred: explicit provider + bare model id.
	if (settings?.provider && settings?.model) {
		const configured = registry.find(settings.provider, settings.model);
		if (configured) {
			return { model: configured, effort };
		}
	}

	// Legacy: a single model field that may be a bare id or provider/model ref.
	if (settings?.model) {
		const configured = findExactModelReferenceMatch(
			settings.model,
			registry.getAvailable(),
		);
		if (configured) {
			return { model: configured, effort };
		}
	}

	return { model: activeModel, effort };
}

function buildSystemPrompt(goal: string | null): string {
	return `You are a context transfer assistant. You receive a conversation history plus structured metadata (session state, todos, git state, document files, loaded skills, working directory, context usage).

${handoffGoalBlock(goal)}

Write a handoff document summarising the current conversation so a fresh agent can continue the work.

${HANDOFF_CRITICAL_RULES}

The output must:
1. Open with ## Role & Brief when the conversation shows a distinct role, agent or persona and the brief it worked to (standing instructions, constraints, definition of done) — terse bullets
2. Write ## Session State from the payload's ## Session State block (mode, current state, done marks as "- <id> — <evidence>", transition path, keep or route decision). Omit ## Session State entirely when the payload has no ## Session State block
3. Summarise what was done and what matters (decisions, findings, approaches) in ## Context — reference specs, plans, ADRs, issues by path/URL instead of reproducing them — and include verification state (what was tested or checked, with the result) and approaches tried and rejected, each with why
4. Add ## Key Facts: exact identifiers, paths, versions, commands, numbers and constraints the next session must not rediscover
5. Include relevant file paths that were discussed or modified
6. Carry forward the todo list (preserving done/pending state)
7. For each git repo involved (there may be multiple across different working directories), include the repo's working directory, branch, and key recent changes. Add the Checkout (main checkout or linked worktree), ahead/behind and PR lines only when the payload or conversation shows them — drop any line you do not know. Omit the Git State section entirely if no git repos were involved.
8. Add ## In-Flight for unfinished work (half-applied edits, running processes, pending reviews, uncommitted experiments) with how to resume or clean it up, and ## Open Questions for unresolved questions with who decides and the default assumed
9. Suggest only skills the next session's state checklist does not already load
10. State the next task clearly
11. End with the ## Next Task section — this is extracted and sent as the live prompt to the new session

Use exactly this output format — omit any section that has no content:

${HANDOFF_OUTPUT_TEMPLATE}

IMPORTANT: End with ## Next Task; write nothing after it. Output only the prompt — no preamble, no "Here is the prompt:".`;
}

function buildUserPayload(opts: {
	conversationText: string;
	todos: string | null;
	git: GitContext | null;
	documentFiles: DocumentFile[];
	skills: string | null;
	cwd: string;
	contextUsage: ContextUsage | undefined;
	carryPlan: CarryPlan | null;
}): string {
	const sections: string[] = [
		`## Conversation History\n\n${opts.conversationText}`,
	];

	const sessionStateBlock = renderSessionStateBlock(opts.carryPlan);
	if (sessionStateBlock) sections.push(sessionStateBlock);

	if (opts.todos) {
		sections.push(`## Current Todos\n\n${opts.todos}`);
	}

	if (opts.git && opts.git.repos.length > 0) {
		const isMultiRepo = opts.git.repos.length > 1;
		const repoSections = opts.git.repos.map((repo) => {
			const lines: string[] = [
				`Working directory: ${repo.workingDirectory}`,
				`Branch: ${repo.branch}`,
			];
			if (repo.status) lines.push(`\nUncommitted changes:\n${repo.status}`);
			if (repo.diffStat) lines.push(`\nDiff stat (HEAD):\n${repo.diffStat}`);
			if (repo.recentCommits)
				lines.push(`\nRecent commits:\n${repo.recentCommits}`);
			return isMultiRepo
				? `### ${repo.path}\n${lines.join("\n")}`
				: lines.join("\n");
		});
		sections.push(`## Git Context\n\n${repoSections.join("\n\n")}`);
	}

	if (opts.documentFiles.length > 0) {
		sections.push(
			`## Document Files\n\n${opts.documentFiles
				.map((file) => `- ${file.path} — ${file.provenance}`)
				.join("\n")}`,
		);
	}

	if (opts.skills) {
		sections.push(`## Loaded Skills\n\n${opts.skills}`);
	}

	if (opts.contextUsage) {
		const { tokens, contextWindow, percent } = opts.contextUsage;
		const pct = percent == null ? "unknown" : `${percent.toFixed(0)}%`;
		const tok =
			tokens == null
				? `? / ${contextWindow.toLocaleString()} tokens`
				: `${tokens.toLocaleString()} / ${contextWindow.toLocaleString()} tokens`;
		sections.push(`## Context Usage\n\n${tok} (${pct} of context window)`);
	}

	sections.push(`## Working Directory\n\n${opts.cwd}`);

	return sections.join("\n\n");
}

/** Compact k-notation for progress lines (1234 → "1.2k"). */
function formatK(n: number): string {
	return n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}k`;
}

export interface PromptGenerationInput {
	goal: string | null;
	conversationText: string;
	todos: string | null;
	git: GitContext | null;
	documentFiles: DocumentFile[];
	skills: string | null;
	cwd: string;
	contextUsage: ContextUsage | undefined;
	carryPlan: CarryPlan | null;
}

export async function generateHandoffPrompt(
	ctx: ExtensionCommandContext,
	input: PromptGenerationInput,
	settings: HandoffSettings | null,
	report?: (status: string) => void,
	signal?: AbortSignal,
): Promise<HandoffPromptResult> {
	if (!ctx.model) {
		return { prompt: "", error: "No model selected" };
	}

	const systemPrompt = buildSystemPrompt(input.goal);
	const userPayload = buildUserPayload({
		conversationText: input.conversationText,
		todos: input.todos,
		git: input.git,
		documentFiles: input.documentFiles,
		skills: input.skills,
		cwd: input.cwd,
		contextUsage: input.contextUsage,
		carryPlan: input.carryPlan,
	});

	const initialLine = `Generating handoff prompt · context: ${formatK(input.conversationText.length)}`;

	// Statuses go to the caller's `report` sink and — when a standalone loader
	// exists — also update the loader line.
	const runGeneration = async (
		loader: HandoffLoader | undefined,
	): Promise<HandoffPromptResult> => {
		const startedAt = Date.now();
		const status = (line: string) => {
			loader?.setLine(line);
			report?.(line);
		};

		const { model: handoffModel, effort } = resolveHandoffModel(
			ctx.model!,
			ctx.modelRegistry,
			settings,
		);

		// Warn when the configured handoff model isn't available in the registry.
		if (settings?.model && handoffModel.id !== settings.model) {
			ctx.ui.notify(
				`Handoff model "${settings.model}" not available; using active model "${handoffModel.id}"`,
				"info",
			);
			status(`fallback: ${handoffModel.id}`);
		}

		status(initialLine);
		status(
			`Generating with ${handoffModel.provider}/${handoffModel.id} (effort: ${effort ?? "off"})`,
		);

		// Try configured model first; fall back to active model on failure.
		const modelsToTry: Model<Api>[] = [handoffModel];
		if (handoffModel !== ctx.model!) {
			modelsToTry.push(ctx.model!);
		}

		let lastError: string | undefined;

		for (const model of modelsToTry) {
			try {
				// Generation goes through the registry (full auth/env/baseUrl chain
				// inherited), which returns only the final message — progress is the
				// coarse onResponse transition, not per-delta counters.
				const text = await generateWithModel(
					model,
					ctx.modelRegistry,
					{ systemPrompt, userPayload },
					signal ?? loader?.signal,
					effort,
					() =>
						status(`Generating with ${model.provider}/${model.id} · generating…`),
				);

				if (text === null) {
					return { prompt: null }; // aborted
				}
				if (text.trim()) {
					return {
						prompt: text,
						modelId: model.id,
						modelProvider: model.provider,
						durationMs: Date.now() - startedAt,
						outputChars: text.length,
					};
				}
			} catch (err) {
				lastError =
					err instanceof Error
						? err.message
						: `Model ${model.id} failed: ${String(err)}`;
				// Notify so the user sees per-model failures before the final error.
				ctx.ui.notify(lastError, "error");
			}
		}

		return {
			prompt: "",
			error:
				lastError ?? "No handoff content was generated by any available model.",
		};
	};

	const handleFailure = (err: unknown): HandoffPromptResult => {
		console.error("Handoff generation failed:", err);
		return {
			prompt: null,
			error:
				err instanceof Error
					? err.message
					: `Handoff generation failed: ${String(err)}`,
		};
	};

	// Executor-driven mode: the caller owns the loader UI and receives phase
	// lines via `report`; generation runs headless here.
	if (report) {
		return runGeneration(undefined).catch(handleFailure);
	}

	return ctx.ui.custom<HandoffPromptResult>((tui, theme, _kb, done) => {
		const loader = new HandoffLoader(tui, theme, initialLine, () =>
			done({ prompt: null }),
		);

		runGeneration(loader)
			.then(done)
			.catch((err) => done(handleFailure(err)));

		return loader;
	});
}
