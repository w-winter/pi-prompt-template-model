import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore,
	type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import promptModelExtension from "../index.ts";

const presets = {
	planning: { thinkingByModel: { "faux/base": "high" } },
	review: { model: "faux/reviewer", thinking: "medium" },
	unavailable: { model: "faux/missing", thinking: "high" },
	unsupported: { model: "faux/reviewer", thinking: "max" },
};

async function setup(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "phase-presets-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { force: true, recursive: true });
	});
	const config = join(root, "prompt-template-model.json");
	writeFileSync(config, JSON.stringify({ presets }));
	mkdirSync(join(root, "prompts"));
	writeFileSync(join(root, "prompts", "brief.md"), "---\nthinking: medium\n---\nSummarize");
	const fake = fauxProvider({ models: [{ id: "base", reasoning: true }, { id: "reviewer", reasoning: true }] });
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(fake.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: root, agentDir: root, settingsManager, extensionFactories: [promptModelExtension],
		noExtensions: true, noContextFiles: true, noSkills: true, noThemes: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: root, agentDir: root, modelRuntime, model: fake.getModel(), thinkingLevel: "low",
		sessionManager: SessionManager.inMemory(root), settingsManager, resourceLoader, noTools: "builtin",
	});
	const errors: string[] = [];
	t.after(() => {
		session.dispose();
		assert.deepEqual(errors, []);
	});
	await session.bindExtensions({ onError: error => errors.push(error.error) });
	const requests: string[] = [];
	const record: FauxResponseFactory = (_context, options, _state, model) => {
		requests.push(model.id + "/" + options?.reasoning);
		return fauxAssistantMessage("Ready");
	};
	async function request(tool: string, args: Record<string, string>) {
		fake.setResponses([fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: "toolUse" }), record]);
		await session.prompt("Change phase");
		await session.waitForIdle();
		assert.equal(fake.getPendingResponseCount(), 0);
	}
	const activate = (name: string) => request("activate_preset", { name });
	const restore = () => request("restore_preset", {});
	return { session, fake, activate, restore, record, requests, config };
}

test("a planning preset lasts through a reply, a temporary template and a late critique", async t => {
	const { session, fake, activate, restore, record, requests } = await setup(t);
	await activate("planning");
	fake.setResponses([record, record, record]);
	await session.prompt("Use the existing API");
	await session.prompt("/brief");
	await session.sendCustomMessage(
		{ customType: "subagent_result", display: true, content: "Critique ready" }, { triggerTurn: true },
	);
	await restore();
	assert.deepEqual(requests, ["base/high", "base/high", "base/medium", "base/high", "base/low"]);
});

test("a model preset restores the original selection manually without starting another run", async t => {
	const { session, fake, activate, requests, config } = await setup(t);
	await session.prompt("/prompt-tool on");
	assert.deepEqual(JSON.parse(readFileSync(config, "utf8")).presets, presets);
	await activate("review");
	assert.deepEqual(requests, ["reviewer/medium"]);
	const calls = fake.state.callCount;
	await session.prompt("/prompt-preset restore");
	assert.equal(session.model?.id, "base");
	assert.equal(session.thinkingLevel, "low");
	assert.equal(fake.state.callCount, calls);
});

test("reloading during a phase keeps the restore point for the current session", async t => {
	const { session, activate } = await setup(t);
	await activate("planning");
	await session.reload();
	assert.equal(session.thinkingLevel, "high");
	await session.prompt("/prompt-preset restore");
	assert.equal(session.thinkingLevel, "low");
});

test("manual effort selection supersedes the active preset", async t => {
	const { session, activate, restore, requests } = await setup(t);
	await activate("review");
	session.setThinkingLevel("high");
	await restore();
	assert.deepEqual(requests, ["reviewer/medium", "reviewer/high"]);
});

test("invalid selections leave the caller on its original model and effort", async t => {
	const { session, activate, requests } = await setup(t);
	for (const name of ["unsupported", "unavailable"]) {
		await activate(name);
		const result = session.messages.findLast(message => message.role === "toolResult");
		assert.ok(result?.isError);
		assert.match(JSON.stringify(result.content), /faux\/(missing|reviewer)/);
	}
	assert.deepEqual(requests, ["base/low", "base/low"]);
});

test("aborting a later run restores the selection without continuing work", async t => {
	const { session, fake, activate } = await setup(t);
	await activate("review");
	assert.equal(session.model?.id, "reviewer");
	const started = Promise.withResolvers<void>();
	fake.setResponses([async (_context, options) => {
		started.resolve();
		await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
		return fauxAssistantMessage("Stopped", { stopReason: "aborted" });
	}]);
	const run = session.prompt("Cancel this work");
	await started.promise;
	await session.abort();
	await run;
	assert.equal(session.model?.id, "base");
	assert.equal(session.thinkingLevel, "low");
	assert.equal(fake.state.callCount, 3);
});
