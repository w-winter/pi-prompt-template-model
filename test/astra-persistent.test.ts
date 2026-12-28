import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { persistentMode, restoreAstraGuard, setPersistent } from "../astra-persistent.ts";

function codex(pi: ExtensionAPI) {
  pi.events.on("pi-codex-persistent:v1", probe => {
    if (probe instanceof Object && "native" in probe) probe.native = true;
  });
  pi.registerCommand("persistent", {
    handler: async (args, ctx) => {
      pi.appendEntry("codex-persistent", {
        protocol: 1, sessionId: ctx.sessionManager.getSessionId(), enabled: args === "on",
      });
    },
  });
}

for (const original of ["off", "session"] as const) {
  test("rewinding an Astra turn on another model restores Persistent mode: " + original, async t => {
    const models = fauxProvider({
      provider: "openai-codex",
      models: [{ id: "base" }, { id: "gpt-6.3-astra", reasoning: true }],
    });
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(models.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const settingsManager = SettingsManager.inMemory();
    const sessionManager = SessionManager.inMemory();
    let api: ExtensionAPI | undefined;
    const resourceLoader = new DefaultResourceLoader({
      cwd: process.cwd(), agentDir: process.cwd(), settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [codex, pi => {
        api = pi;
        restoreAstraGuard(pi);
      }],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      modelRuntime, model: models.getModel(), settingsManager, sessionManager, resourceLoader,
    });
    const errors: string[] = [];
    t.after(async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    });
    await session.bindExtensions({ onError: error => errors.push(error.error) });
    if (original === "session") await session.prompt("/persistent on");
    assert.ok(api);
    const ctx = session.extensionRunner.createContext();
    const astra = models.getModel("gpt-6.3-astra");
    assert.ok(astra);
    await session.setModel(astra);
    setPersistent(api, ctx, "astra");
    models.setResponses([fauxAssistantMessage("Ready")]);
    await session.prompt("Review");
    await session.setModel(models.getModel());
    assert.equal(persistentMode(api, ctx), "off");
    setPersistent(api, ctx, original);

    const turn = sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "user");
    assert.ok(turn?.parentId);
    // Pi 1.11+ fires session_tree when idle. The test SDK (1.4) still marks navigation as busy.
    const oldLeafId = sessionManager.getLeafId();
    sessionManager.branch(turn.parentId);
    await session.extensionRunner.emit({ type: "session_tree", oldLeafId, newLeafId: turn.parentId });
    assert.deepEqual(errors, []);
    assert.equal(persistentMode(api, ctx), original);
  });
}
