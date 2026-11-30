import assert from "node:assert/strict";
import type { CustomBlockDefinition, PipelineGraph, StudioModel } from "../lib/pipeline";
import { createPipelineFile, createPipelineMarkdown, importPipelineFile, parsePipelineFile, pipelineFileName, PipelineFileError } from "../components/pipeline/pipeline-file";
import { initialState } from "../components/pipeline/studio-state";

const model = (id: string, name = id, extra: Partial<StudioModel> = {}): StudioModel => ({
  id, name, model: `vendor/${name}`, baseUrl: "https://openrouter.ai/api/v1", contextWindow: 32_000, ...extra,
});

const graph: PipelineGraph = {
  nodes: [
    { id: "start", type: "start", x: 0, y: 0, label: "Start" },
    { id: "write", type: "model", x: 200, y: 0, label: "Write", modelId: "m-writer", prompt: "Write it." },
    { id: "fetch", type: "custom", x: 400, y: 0, label: "Fetch", customBlockId: "b-fetch" },
    { id: "output", type: "output", x: 600, y: 0, label: "Output" },
  ],
  edges: [
    { id: "e1", from: "start", to: "write", port: "out", curve: { x: 10, y: -5 } },
    { id: "e2", from: "write", to: "fetch", port: "out" },
    { id: "e3", from: "fetch", to: "output", port: "out" },
  ],
};
const fetchBlock: CustomBlockDefinition = {
  id: "b-fetch", name: "Fetch", apiKey: "block-secret-value",
  action: { kind: "http", method: "GET", url: "https://api.example.com/items", headers: { "X-Version": "1" } },
};

function workspace() {
  const state = initialState();
  return { ...state, models: [model("m-writer", "writer", { apiKey: "sk-or-v1-abcdefghijklmnopqrstuvwxyz" }), model("m-unused", "unused")], customBlocks: [fetchBlock] };
}

function exported() {
  const state = workspace();
  const secrets = [...state.models, ...state.customBlocks].flatMap((item) => item.apiKey ? [item.apiKey] : []);
  return createPipelineFile({ name: "Daily brief", input: "seed", graph }, state.models, state.customBlocks, secrets);
}

export function registerPipelineFileTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("pipeline export includes only referenced models and blocks and never API keys", () => {
    const text = exported();
    const file = JSON.parse(text);
    assert.equal(file.format, "whittle.pipeline");
    assert.deepEqual(file.models.map((m: StudioModel) => m.id), ["m-writer"]);
    assert.deepEqual(file.customBlocks.map((b: CustomBlockDefinition) => b.id), ["b-fetch"]);
    assert.ok(!text.includes("apiKey") && !text.includes("sk-or-v1") && !text.includes("block-secret-value"));
    assert.equal(pipelineFileName("Daily brief / v2"), "Daily-brief-v2.whittle.json");
  });

  test("pipeline export is blocked when a prompt contains a credential", () => {
    const state = workspace();
    const leaky: PipelineGraph = { ...graph, nodes: graph.nodes.map((n) => n.id === "write" ? { ...n, prompt: "Use sk-or-v1-abcdefghijklmnopqrstuvwxyz" } : n) };
    assert.throws(() => createPipelineFile({ name: "x", input: "", graph: leaky }, state.models, state.customBlocks), PipelineFileError);
  });

  test("importing into the same workspace reuses matching models and blocks", () => {
    const state = workspace();
    const result = importPipelineFile(exported(), state);
    assert.equal(result.models.length, state.models.length);
    assert.equal(result.customBlocks.length, state.customBlocks.length);
    assert.deepEqual(result.addedModels, []);
    assert.equal(result.pipeline.saved, false);
    assert.notEqual(result.pipeline.id, state.pipelines[0].id);
    assert.equal(result.pipeline.graph.edges[0].curve?.x, 10);
    assert.equal(result.models.find((m) => m.id === "m-writer")?.apiKey, "sk-or-v1-abcdefghijklmnopqrstuvwxyz");
  });

  test("importing into an empty workspace adds keyless models and blocks", () => {
    const empty = initialState();
    const result = importPipelineFile(exported(), empty);
    assert.deepEqual(result.addedModels, ["writer"]);
    assert.deepEqual(result.addedBlocks, ["Fetch"]);
    assert.ok(result.models.every((m) => m.apiKey === undefined));
    assert.ok(result.customBlocks.every((b) => b.apiKey === undefined));
    assert.equal(result.pipeline.name, "Daily brief");
  });

  test("importing remaps colliding IDs instead of overwriting existing definitions", () => {
    const state = initialState();
    const other = { ...state, models: [model("m-writer", "different")], customBlocks: [{ ...fetchBlock, apiKey: undefined, name: "Other fetch" }] };
    const result = importPipelineFile(exported(), other);
    const writeNode = result.pipeline.graph.nodes.find((n) => n.id === "write")!;
    const fetchNode = result.pipeline.graph.nodes.find((n) => n.id === "fetch")!;
    assert.notEqual(writeNode.modelId, "m-writer");
    assert.equal(result.models.find((m) => m.id === writeNode.modelId)?.model, "vendor/writer");
    assert.notEqual(fetchNode.customBlockId, "b-fetch");
    assert.equal(result.models.find((m) => m.id === "m-writer")?.name, "different");
  });

  test("shared Markdown text describes the pipeline and imports back exactly", () => {
    const markdown = createPipelineMarkdown(exported());
    assert.match(markdown, /^# Whittle pipeline: Daily brief/);
    assert.match(markdown, /\*\*Write\*\* \(Model\)/);
    assert.match(markdown, /Model: writer \(`vendor\/writer`\)/);
    assert.match(markdown, /Next: Fetch/);
    assert.match(markdown, /> Write it\./);
    assert.ok(!markdown.includes("apiKey") && !markdown.includes("sk-or-v1"));
    const fromText = importPipelineFile(markdown, initialState());
    const fromJson = importPipelineFile(exported(), initialState());
    assert.deepEqual(fromText.pipeline.graph, fromJson.pipeline.graph);
    // Surrounding chat text and a re-labelled json fence still import.
    const chat = `hey, try my pipeline:\n\n${markdown}\n\nthanks!`;
    assert.equal(importPipelineFile(chat, initialState()).pipeline.name, "Daily brief");
    const relabelled = "Here:\n```json\n" + exported() + "\n```";
    assert.equal(importPipelineFile(relabelled, initialState()).pipeline.name, "Daily brief");
    assert.throws(() => importPipelineFile("# Just notes\nno pipeline here", initialState()), PipelineFileError);
  });

  test("descriptions and example inputs travel through files, share text and imports", () => {
    const text = createPipelineFile({ name: "Deck", input: "", graph, description: "  Builds a slide deck from a topic.  ", exampleInput: "Q3 results for sales" }, workspace().models, workspace().customBlocks);
    const file = JSON.parse(text);
    assert.equal(file.pipeline.description, "Builds a slide deck from a topic.");
    assert.equal(file.pipeline.exampleInput, "Q3 results for sales");
    const parsed = parsePipelineFile(text);
    assert.equal(parsed.description, "Builds a slide deck from a topic.");
    const markdown = createPipelineMarkdown(text);
    assert.match(markdown, /# Whittle pipeline: Deck\n\n> Builds a slide deck from a topic\./);
    assert.match(markdown, /## Example input\n\n> Q3 results for sales/);
    const imported = importPipelineFile(markdown, initialState());
    assert.equal(imported.pipeline.description, "Builds a slide deck from a topic.");
    assert.equal(imported.pipeline.exampleInput, "Q3 results for sales");
    const tooLong = JSON.parse(text); tooLong.pipeline.description = "x".repeat(501);
    assert.throws(() => parsePipelineFile(JSON.stringify(tooLong)), PipelineFileError);
    const blank = JSON.parse(createPipelineFile({ name: "Plain", input: "", graph, description: "   " }, workspace().models, workspace().customBlocks));
    assert.equal("description" in blank.pipeline, false);
  });

  test("pipeline import rejects malformed or foreign files and strips unknown fields", () => {
    const state = initialState();
    assert.throws(() => importPipelineFile("not json", state), /not valid JSON/);
    assert.throws(() => importPipelineFile(JSON.stringify({ format: "other" }), state), /not a Whittle pipeline/);
    assert.throws(() => importPipelineFile(JSON.stringify({ ...JSON.parse(exported()), version: 99 }), state), /Unsupported/);
    const file = JSON.parse(exported());
    file.pipeline.graph.nodes[1].modelId = "missing-model";
    assert.throws(() => importPipelineFile(JSON.stringify(file), state), PipelineFileError);
    const extra = JSON.parse(exported());
    extra.pipeline.graph.nodes[0].injected = "<script>";
    extra.models[0].apiKey = "smuggled-key-value";
    const result = importPipelineFile(JSON.stringify(extra), state);
    assert.ok(!("injected" in result.pipeline.graph.nodes[0]));
    assert.ok(result.models.every((m) => m.apiKey === undefined));
  });

  test("parsePipelineFile validates a file on its own and never returns keys", () => {
    const parsed = parsePipelineFile(exported());
    assert.equal(parsed.name, "Daily brief");
    assert.equal(parsed.input, "seed");
    assert.deepEqual(parsed.models.map((m) => m.id), ["m-writer"]);
    assert.deepEqual(parsed.customBlocks.map((b) => b.id), ["b-fetch"]);
    assert.deepEqual(parsed.graph.nodes.map((n) => n.id), ["start", "write", "fetch", "output"]);
    const smuggled = JSON.parse(exported());
    smuggled.models[0].apiKey = "smuggled-key-value";
    smuggled.customBlocks[0].apiKey = "smuggled-key-value";
    smuggled.pipeline.graph.nodes[1].injected = true;
    const clean = parsePipelineFile(JSON.stringify(smuggled));
    assert.ok(!JSON.stringify(clean).includes("smuggled") && !JSON.stringify(clean).includes("injected"));
    assert.throws(() => parsePipelineFile("x".repeat(2 * 1024 * 1024 + 1)), /larger than 2 MiB/);
    assert.throws(() => parsePipelineFile("[]"), /not a Whittle pipeline/);
    const orphan = JSON.parse(exported());
    orphan.customBlocks = [];
    assert.throws(() => parsePipelineFile(JSON.stringify(orphan)), PipelineFileError);
  });
}
