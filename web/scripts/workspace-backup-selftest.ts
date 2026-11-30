import assert from "node:assert/strict";
import { applyWorkspaceBackup, createWorkspaceBackup, readWorkspaceBackup, WorkspaceBackupError } from "../components/pipeline/workspace-backup";
import { initialState } from "../components/pipeline/studio-state";

const KEY = "backup-test-key-value-12345";

function workspace() {
  const state = initialState();
  state.models = [{ id: "m", name: "Writer", model: "vendor/writer", baseUrl: "https://example.com/v1", contextWindow: 8192, apiKey: KEY }];
  state.customBlocks = [{ id: "b", name: "API", apiKey: "block-key-value-123456", action: { kind: "http", method: "GET", url: "https://api.example.com/x" } }];
  state.conversations = [{ id: "c", title: "Hello", modelId: "m", pipelineId: null, system: "", historyLimit: 40, messages: [{ id: "1", role: "user", content: "hi", createdAt: 1 }] }];
  state.activeConversationId = "c";
  state.pipelines[0] = { ...state.pipelines[0], description: "Default pipeline", starred: true };
  return state;
}

export function registerWorkspaceBackupTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("workspace backups hold everything except keys and restore with the same validation", () => {
    const text = createWorkspaceBackup(workspace(), [KEY, "block-key-value-123456"], new Date("2026-12-01T00:00:00Z"));
    assert.ok(!text.includes(KEY) && !text.includes("block-key-value") && !text.includes("apiKey"));
    const { state, summary } = readWorkspaceBackup(text);
    assert.deepEqual(summary, { pipelines: 1, conversations: 1, models: 1, customBlocks: 1, artifacts: 0, needsReview: 0, exportedAt: "2026-12-01T00:00:00.000Z" });
    assert.equal(state.pipelines[0].description, "Default pipeline");
    assert.equal(state.pipelines[0].starred, true);
    assert.equal(state.conversations[0].messages[0].content, "hi");
    assert.equal(state.models[0].apiKey, undefined);
  });

  test("restoring keeps keys already in this browser for the same models only", () => {
    const { state } = readWorkspaceBackup(createWorkspaceBackup(workspace(), [KEY]));
    const kept = applyWorkspaceBackup(workspace(), state);
    assert.equal(kept.models[0].apiKey, KEY);
    const elsewhere = initialState();
    elsewhere.models = [{ id: "m", name: "Writer", model: "vendor/writer", baseUrl: "https://other.example.com/v1", contextWindow: 8192, apiKey: "other-endpoint-key" }];
    assert.equal(applyWorkspaceBackup(elsewhere, state).models[0].apiKey, undefined, "a key for a different endpoint is not reused");
  });

  test("backups refuse when a key appears in a chat, and reject foreign or damaged files", () => {
    const leaky = workspace();
    leaky.conversations[0].messages[0].content = `my key is ${KEY}`;
    assert.throws(() => createWorkspaceBackup(leaky, [KEY]), WorkspaceBackupError);
    assert.throws(() => readWorkspaceBackup("nope"), /not valid JSON/);
    assert.throws(() => readWorkspaceBackup(JSON.stringify({ format: "whittle.pipeline", version: 1 })), /single pipeline file/);
    assert.throws(() => readWorkspaceBackup(JSON.stringify({ format: "whittle.workspace", version: 9 })), /Unsupported/);
    assert.throws(() => readWorkspaceBackup(JSON.stringify({ format: "whittle.workspace", version: 1, workspace: { version: 3 } })), /damaged/);
    const smuggled = JSON.parse(createWorkspaceBackup(workspace(), [KEY]));
    smuggled.workspace.models[0].apiKey = "smuggled-key-value";
    assert.equal(readWorkspaceBackup(JSON.stringify(smuggled)).state.models[0].apiKey, undefined);
  });
}
