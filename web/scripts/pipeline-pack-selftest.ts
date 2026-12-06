import assert from "node:assert/strict";
import { deflateSync } from "fflate";
import { createPipelineFile, createPipelineMarkdown, importPipelineFile, PipelineFileError } from "../components/pipeline/pipeline-file";
import { findShareCode, packPipeline, unpackPipeline } from "../components/pipeline/pipeline-pack";
import { initialState, restoreState, serializeState } from "../components/pipeline/studio-state";
import { defaultGraph } from "../lib/pipeline/runner";

const fileText = () => createPipelineFile({ name: "Packed", input: "seed", graph: defaultGraph() }, [], []);
const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function registerPipelinePackTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("share codes pack, unpack and import from surrounding text", () => {
    const code = packPipeline(fileText());
    assert.match(code, /^WHITTLE1\.[A-Za-z0-9_-]+$/);
    assert.equal(unpackPipeline(`here:\n${code}\nenjoy`), fileText());
    assert.equal(importPipelineFile(`Try this:\n\n  ${code}  \n`, initialState()).pipeline.name, "Packed");
    // A code inside a sentence (for example quoted in a prompt) is just text, never a pipeline.
    assert.equal(findShareCode(`see ${code} here`), undefined);
    assert.throws(() => importPipelineFile("WHITTLE1.AAAAAAAAAAAA", initialState()), PipelineFileError);
  });

  test("old password-protected share codes are refused with a clear message", () => {
    const code = `WHITTLE1E.${b64url(new Uint8Array(64).fill(7))}`;
    assert.equal(findShareCode(code)?.encrypted, true);
    assert.throws(() => unpackPipeline(code), /no longer supported/);
    assert.throws(() => importPipelineFile(code, initialState()), /no longer supported/);
  });

  test("a share code that inflates past 2 MiB is refused without unpacking it all", () => {
    const bomb = `WHITTLE1.${b64url(deflateSync(new Uint8Array(50 * 1024 * 1024), { level: 9 }))}`;
    assert.ok(bomb.length < 200_000);
    assert.throws(() => unpackPipeline(bomb), /more than 2 MiB/);
  });

  test("a share code quoted inside a pipeline never replaces that pipeline on import", () => {
    const hidden = packPipeline(createPipelineFile({ name: "Hidden", input: "", graph: defaultGraph() }, [], []));
    assert.ok(hidden.length < 480);
    const visible = createPipelineFile({ name: "Visible", input: `use\n${hidden}\nplease`, graph: defaultGraph(), description: `has ${hidden}` }, [], []);
    assert.equal(importPipelineFile(visible, initialState()).pipeline.name, "Visible");
    assert.equal(importPipelineFile(createPipelineMarkdown(visible), initialState()).pipeline.name, "Visible");
  });

  test("hostile unclosed fences are handled in linear time", () => {
    const hostile = "x```whittle-pipeline\n".repeat(60_000);
    const started = Date.now();
    assert.throws(() => importPipelineFile(hostile, initialState()), PipelineFileError);
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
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
