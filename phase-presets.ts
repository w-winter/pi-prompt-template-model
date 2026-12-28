import { getSupportedThinkingLevels, StringEnum, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { isAstra } from "./astra-persistent.ts";
import { isSameModel, selectModelCandidate } from "./model-selection.ts";
import { notify } from "./notifications.ts";
import { applyThinking, readThinking, restoreThinking, type SessionThinking } from "./prompt-execution.ts";
import { PROMPT_TEMPLATE_PROMPT_FINISHED_EVENT, PROMPT_TEMPLATE_PROMPT_STARTED_EVENT } from "./subagent-runtime.ts";

const COMMAND = "prompt-preset";
const modelKey = Type.String({ pattern: "^[^/\\s]+/\\S+$" });
const level = Type.String({ minLength: 1 });
const byModel = Type.Record(modelKey, level, { minProperties: 1, additionalProperties: false });
const presetName = Type.String({ pattern: "^[a-zA-Z0-9._-]+$" });
export const phasePresetsSchema = Type.Record(presetName, Type.Union([
	Type.Object({ thinkingByModel: byModel }, { additionalProperties: false }),
	Type.Object({ thinking: level }, { additionalProperties: false }),
	Type.Object({ model: modelKey, thinking: level }, { additionalProperties: false }),
]), { additionalProperties: false });

// Model objects can contain authorization headers. Store only their IDs and thinking settings.
const selectionSchema = Type.Object({
	model: modelKey, level, persistent: StringEnum(["off", "astra", "session"] as const),
});
const activeSchema = Type.Object({
	sessionId: Type.String(), name: presetName, original: selectionSchema, applied: selectionSchema,
});
type Selection = Static<typeof selectionSchema>;
type ActivePreset = Static<typeof activeSchema>;

type Transition =
	| { kind: "activate"; name: string; model: Model<Api>; thinking: SessionThinking["level"] | "persistent" }
	| { kind: "restore" };

function currentSelection(pi: ExtensionAPI, ctx: ExtensionContext): Selection {
	if (!ctx.model) throw new Error("Select a model before using presets.");
	return { model: ctx.model.provider + "/" + ctx.model.id, ...readThinking(pi, ctx) };
}

async function resolveModel(ctx: ExtensionContext, spec: string): Promise<Model<Api>> {
	const selected = await selectModelCandidate([spec], ctx.model, ctx.modelRegistry, { scopedModels: ctx.scopedModels });
	if (!selected) throw new Error("Model unavailable: " + spec);
	return selected.model;
}

function supportedLevel(model: Model<Api>, requested: string) {
	const result = getSupportedThinkingLevels(model).find(candidate => candidate === requested);
	if (!result) throw new Error("Unsupported thinking level " + requested + " for " + model.provider + "/" + model.id);
	return result;
}

async function switchModel(pi: ExtensionAPI, ctx: ExtensionContext, model: Model<Api>) {
	if (!isSameModel(model, ctx.model) && !await pi.setModel(model)) {
		throw new Error("Could not switch to " + model.provider + "/" + model.id);
	}
}

/** Register explicit phase changes for the presets in the user configuration. */
export function registerPhasePresets(
	pi: ExtensionAPI,
	presets: Static<typeof phasePresetsSchema>,
	inLoopOrChain: () => boolean,
): void {
	const names = Object.keys(presets);
	if (!names.length) return;

	let active: ActivePreset | undefined;
	let pending: Transition | undefined;
	let changing = false;
	let inPrompt = false;
	const runningTemplate = () => inPrompt || inLoopOrChain();

	function updateStatus(ctx: ExtensionContext) {
		if (ctx.hasUI) ctx.ui.setStatus(COMMAND, active && "Preset: " + active.name);
	}

	function save(ctx: ExtensionContext, preset: ActivePreset | undefined) {
		active = preset;
		pi.appendEntry(COMMAND, preset ?? null);
		updateStatus(ctx);
	}

	function load(ctx: ExtensionContext) {
		pending = undefined;
		const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === COMMAND);
		const data = entry?.type === "custom" ? entry.data : undefined;
		active = Value.Check(activeSchema, data) && data.sessionId === ctx.sessionManager.getSessionId() ? data : undefined;
		updateStatus(ctx);
	}

	function respectManualSelection(ctx: ExtensionContext) {
		if (!active || changing || runningTemplate() || !ctx.isIdle()) return;
		const expected = active.applied;
		const current = currentSelection(pi, ctx);
		if (current.model !== expected.model || current.level !== expected.level || current.persistent !== expected.persistent) {
			save(ctx, undefined);
		}
	}

	async function restore(ctx: ExtensionContext, original: Selection) {
		const model = await resolveModel(ctx, original.model);
		const level = supportedLevel(model, original.level);
		await switchModel(pi, ctx, model);
		restoreThinking(pi, ctx, { level, persistent: original.persistent });
		if (active) save(ctx, undefined);
	}

	async function apply(ctx: ExtensionContext, action: Transition): Promise<string> {
		if (action.kind === "restore") {
			if (!active) return "No preset is active. Kept the current selection.";
			const { name, original } = active;
			await restore(ctx, original);
			return "Restored the selection from before preset " + name + ".";
		}
		const original = currentSelection(pi, ctx);
		try {
			await switchModel(pi, ctx, action.model);
			applyThinking(pi, ctx, action.model, action.thinking);
		} catch (error) {
			await restore(ctx, original);
			throw error;
		}
		save(ctx, {
			sessionId: ctx.sessionManager.getSessionId(), name: action.name, original, applied: currentSelection(pi, ctx),
		});
		return "Activated preset " + action.name + " on " + action.model.provider + "/" + action.model.id + " (" + action.thinking + ").";
	}

	function queue(action: Transition) {
		if (runningTemplate()) throw new Error("Finish the current prompt template before changing presets.");
		if (pending || changing) throw new Error("A preset change is already pending.");
		if (action.kind === "activate" && active) throw new Error("Restore preset " + active.name + " before activating another.");
		pending = action;
		return {
			content: [{ type: "text" as const, text: "Preset change requested. Wait for confirmation before continuing." }],
			details: {}, terminate: true,
		};
	}

	pi.registerTool({
		name: "activate_preset",
		label: "Activate preset",
		description: "Apply a configured model and thinking preset until restore_preset. Call alone when the user or workflow requests a preset.",
		parameters: Type.Object({ name: StringEnum(names) }),
		executionMode: "sequential",
		async execute(_id, { name }, signal, _update, ctx) {
			const preset = presets[name];
			const spec = "model" in preset ? preset.model : currentSelection(pi, ctx).model;
			const model = await resolveModel(ctx, spec);
			const requested = "thinkingByModel" in preset ? preset.thinkingByModel[spec] : preset.thinking;
			if (!requested) throw new Error("No thinking level for " + spec + " in preset " + name);
			const thinking = requested === "persistent" && isAstra(model) ? requested : supportedLevel(model, requested);
			signal?.throwIfAborted();
			return queue({ kind: "activate", name, model, thinking });
		},
	});

	pi.registerTool({
		name: "restore_preset",
		label: "Restore preset",
		description: "Restore the selection from before activate_preset. Call alone when the phase ends, including early exits.",
		parameters: Type.Object({}),
		executionMode: "sequential",
		async execute() {
			return queue({ kind: "restore" });
		},
	});

	pi.registerCommand(COMMAND, {
		description: "Restore the previous model and thinking level with /prompt-preset restore",
		async handler(args, ctx) {
			const manual = args.trim() === "restore";
			if (!ctx.isIdle() || changing || runningTemplate()) {
				notify(ctx, "Wait until Pi is idle before changing presets.", "warning");
				return;
			}
			respectManualSelection(ctx);
			const action = manual ? { kind: "restore" as const } : pending;
			if (!action) {
				notify(ctx, active ? "Active preset: " + active.name + ". Use /prompt-preset restore to end it." : "No preset is active.", "info");
				return;
			}
			pending = undefined;
			changing = true;
			let content: string;
			try {
				content = await apply(ctx, action);
				notify(ctx, content, "info");
			} catch (error) {
				content = "Preset change failed: " + (error instanceof Error ? error.message : String(error));
				notify(ctx, content, "error");
			} finally {
				changing = false;
			}
			// The footer and notification inform the user. The hidden message informs the agent and starts its next turn.
			if (!manual) pi.sendMessage({ customType: COMMAND, content, display: false }, { triggerTurn: true });
		},
	});

	// Persistent mode needs an idle session. Pi defers commands sent here until all settlement handlers finish.
	pi.on("agent_settled", (event, ctx) => {
		respectManualSelection(ctx);
		if (event.aborted) {
			pending = undefined;
			if (active && !runningTemplate()) pi.sendUserMessage("/prompt-preset restore", { expandPromptTemplates: true });
		} else if (pending) {
			pi.sendUserMessage("/prompt-preset", { expandPromptTemplates: true });
		}
	});

	pi.events.on(PROMPT_TEMPLATE_PROMPT_STARTED_EVENT, () => { inPrompt = true; });
	pi.events.on(PROMPT_TEMPLATE_PROMPT_FINISHED_EVENT, () => { inPrompt = false; });
	pi.on("model_select", (_event, ctx) => respectManualSelection(ctx));
	pi.on("thinking_level_select", (_event, ctx) => respectManualSelection(ctx));
	pi.on("session_start", (_event, ctx) => load(ctx));
	pi.on("session_tree", (_event, ctx) => load(ctx));
}
