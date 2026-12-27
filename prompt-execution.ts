import type { Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isAstra, persistentMode, setPersistent, type PersistentMode } from "./astra-persistent.ts";
import { substituteArgs } from "./args.ts";
import { getResolvedModelRef, isSameModel, selectModelCandidate, type ModelSelectionOptions, type RegistryLike, type SelectedModelCandidate } from "./model-selection.ts";
import type { PromptWithModel } from "./prompt-loader.ts";
import { renderTemplateConditionals, type ResolvedModelRef } from "./template-conditionals.ts";

const ASTRA = "openai-codex/gpt-6.3-astra";
// When pi-model-sort is installed, it does not save changes made inside this scope as preferences.
const MODEL_SORT_TEMPORARY_CHANNEL = "pi-model-sort:temporary";

type TemporaryScope = (change: () => void) => void;

export interface SessionThinking {
	level: ThinkingLevel;
	persistent: PersistentMode;
}

function temporarily(pi: ExtensionAPI, change: () => void): void {
	let scope: TemporaryScope = (run) => run();
	pi.events.emit(MODEL_SORT_TEMPORARY_CHANNEL, (modelSortScope: TemporaryScope) => { scope = modelSortScope; });
	scope(change);
}

export function readThinking(pi: ExtensionAPI, ctx: ExtensionContext): SessionThinking {
	return { level: pi.getThinkingLevel(), persistent: persistentMode(pi, ctx) };
}

/** Applies a template's `thinking`. On Astra a fixed level turns Persistent mode off; other models keep the mode as it is. */
export function applyThinking(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	model: ResolvedModelRef,
	thinking: NonNullable<PromptWithModel["thinking"]>,
): void {
	temporarily(pi, () => {
		if (thinking === "persistent") {
			setPersistent(pi, ctx, "astra");
			return;
		}
		if (pi.getThinkingLevel() !== thinking) pi.setThinkingLevel(thinking);
		if (isAstra(model)) setPersistent(pi, ctx, "off");
	});
}

/** Returns the session to a level and Persistent setting recorded by `readThinking`. */
export function restoreThinking(pi: ExtensionAPI, ctx: ExtensionContext, saved: SessionThinking): void {
	temporarily(pi, () => {
		if (pi.getThinkingLevel() !== saved.level) pi.setThinkingLevel(saved.level);
		setPersistent(pi, ctx, saved.persistent);
	});
}

export interface PreparedPromptExecution {
	selectedModel: SelectedModelCandidate;
	content: string;
	warning?: string;
}

export interface EmptyPromptAbort {
	message: string;
	warning?: string;
}

interface PromptExecutionOptions extends ModelSelectionOptions {
	inheritedModel?: Model<any>;
}

export interface RenderedPrompt {
	content?: string;
	warning?: string;
	empty?: string;
}

export function renderPromptForResolvedModel(
	prompt: Pick<PromptWithModel, "name" | "content">,
	args: string[],
	model: Model<any>,
): RenderedPrompt {
	const rendered = renderTemplateConditionals(prompt.content, getResolvedModelRef(model), prompt.name);
	const content = substituteArgs(rendered.content, args);
	if (content.trim().length === 0) {
		return {
			empty: `Prompt \`${prompt.name}\` rendered to an empty message.`,
			warning: rendered.error,
		};
	}
	return {
		content,
		warning: rendered.error,
	};
}

export async function preparePromptExecution(
	prompt: Pick<PromptWithModel, "name" | "content" | "models" | "thinking">,
	args: string[],
	currentModel: Model<any> | undefined,
	modelRegistry: RegistryLike,
	options?: PromptExecutionOptions,
): Promise<PreparedPromptExecution | EmptyPromptAbort | undefined> {
	const selectedModel =
		prompt.models.length === 0
			? (() => {
				const hasInheritedModel = options !== undefined && Object.hasOwn(options, "inheritedModel");
				const inheritedModel = hasInheritedModel ? options.inheritedModel : currentModel;
				if (!inheritedModel) {
					return {
						message: `Prompt \`${prompt.name}\` has no \`model\` configured and there is no active session model to inherit.`,
					};
				}
				return {
					model: inheritedModel,
					alreadyActive: isSameModel(currentModel, inheritedModel),
				};
			})()
			: await selectModelCandidate(prompt.models, currentModel, modelRegistry, options);
	if (!selectedModel) return undefined;
	if ("message" in selectedModel) return selectedModel;
	if (prompt.thinking === "persistent" && !isAstra(selectedModel.model)) {
		return { message: `Prompt ${prompt.name}: thinking: persistent requires ${ASTRA}.` };
	}

	const rendered = renderPromptForResolvedModel(prompt, args, selectedModel.model);
	if (rendered.empty) {
		return {
			message: rendered.empty,
			warning: rendered.warning,
		};
	}

	return {
		selectedModel,
		content: rendered.content ?? "",
		warning: rendered.warning,
	};
}
