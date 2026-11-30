import assert from "node:assert/strict";
import { deflateSync } from "fflate";
import { createPipelineFile, importPipelineFile, PipelineFileError } from "../components/pipeline/pipeline-file";
import { encryptPipeline, findShareCode, packPipeline, PipelinePackError, unlockPipeline, unpackPipeline } from "../components/pipeline/pipeline-pack";
import { initialState, restoreState, serializeState } from "../components/pipeline/studio-state";
import { defaultGraph } from "../lib/pipeline/runner";

const fileText = () => createPipelineFile({ name: "Packed", input: "seed", graph: defaultGraph() }, [], []);
const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function registerPipelinePackTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("share codes pack, unpack and import from surrounding text", () => {
    const code = packPipeline(fileText());
    assert.match(code, /^WHITTLE1\.[A-Za-z0-9_-]+$/);
    assert.equal(unpackPipeline(`here: ${code} enjoy`), fileText());
    assert.equal(importPipelineFile(`Try this ${code}`, initialState()).pipeline.name, "Packed");
    assert.throws(() => importPipelineFile("WHITTLE1.AAAAAAAAAAAA", initialState()), PipelineFileError);
  });

  test("encrypted share codes need the right password and reveal nothing without it", async () => {
    const code = await encryptPipeline(fileText(), "correct horse");
    assert.match(code, /^WHITTLE1E\./);
    assert.ok(!code.includes("Packed"));
    assert.equal(findShareCode(code)?.encrypted, true);
    assert.equal(await unlockPipeline(`msg ${code}`, "correct horse"), fileText());
    await assert.rejects(unlockPipeline(code, "wrong password"), /Wrong password/);
    assert.throws(() => unpackPipeline(code), /password-protected/);
    assert.throws(() => importPipelineFile(code, initialState()), /password-protected/);
    await assert.rejects(encryptPipeline(fileText(), "short"), PipelinePackError);
    // Same input, different salt and IV each time.
    assert.notEqual(await encryptPipeline(fileText(), "correct horse"), code);
  });

  test("a share code that inflates past 2 MiB is refused without unpacking it all", () => {
    const bomb = `WHITTLE1.${b64url(deflateSync(new Uint8Array(50 * 1024 * 1024), { level: 9 }))}`;
    assert.ok(bomb.length < 200_000);
    assert.throws(() => unpackPipeline(bomb), /more than 2 MiB/);
  });

  test("pipeline tabs, stars and autosave restore with safe defaults", () => {
    const state = initialState();
    assert.equal(state.autosavePipelines, true);
    assert.deepEqual(state.openPipelineIds, [state.activePipelineId]);
    const second = { ...state.pipelines[0], id: "p2", name: "Second", starred: true };
    state.pipelines = [...state.pipelines, second];
    state.openPipelineIds = ["p2", "missing", state.activePipelineId, "p2"];
    state.autosavePipelines = false;
    const restored = restoreState(serializeState(state));
    assert.deepEqual(restored.openPipelineIds, ["p2", state.activePipelineId]);
    assert.equal(restored.pipelines.find((pipeline) => pipeline.id === "p2")?.starred, true);
    assert.equal(restored.autosavePipelines, false);
    const legacy = JSON.parse(serializeState(initialState()));
    delete legacy.openPipelineIds; delete legacy.autosavePipelines;
    const fromLegacy = restoreState(JSON.stringify(legacy));
    assert.deepEqual(fromLegacy.openPipelineIds, [fromLegacy.activePipelineId]);
    assert.equal(fromLegacy.autosavePipelines, true);
    const bad = JSON.parse(serializeState(initialState()));
    bad.pipelines[0].starred = "yes";
    assert.throws(() => restoreState(JSON.stringify(bad)));
  });
}
