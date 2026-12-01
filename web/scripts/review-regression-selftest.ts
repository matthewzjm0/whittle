import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createComplete, discoverOpenAIModels } from "../lib/pipeline/provider";
import { runPipeline } from "../lib/pipeline/runner";
import { backEdges } from "../lib/pipeline/reach";
import { validateCompletion } from "../lib/pipeline/validation";
import { checkInputProblems } from "../lib/pipeline/check";
import type { PipelineGraph, PipelineNode } from "../lib/pipeline/types";
import { initialState, restoreRunSettings, restoreState, serializeState } from "../components/pipeline/studio-state";
import { saveArtifact } from "../components/pipeline/artifact-state";
import { extractHtmlDocument, hasLocalAssetReferences, splitHtmlResponse } from "../components/pipeline/html-preview";
import { splitMathText } from "../components/pipeline/math-split";

const node = (id: string, type: PipelineNode["type"]): PipelineNode => ({ id, type, x: 0, y: 0, label: id, ...(type === "variable" ? { variable: id } : {}) });
const graph = (nodes: PipelineNode[], pairs: Array<[string, string, "out" | "pass" | "fail"]>): PipelineGraph => ({ nodes, edges: pairs.map(([from, to, port], i) => ({ id: String(i), from, to, port })) });
async function collect(g: PipelineGraph) {
  const events = [];
  for await (const event of runPipeline({ graph: g, models: [], input: "seed", maxOutputTokens: 64, complete: async () => { throw new Error("unexpected model"); } })) events.push(event);
  return events;
}

export function registerReviewRegressionTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("HTML preview warns about relative CSS and script files without flagging inline or remote assets", () => {
    assert.equal(hasLocalAssetReferences('<link rel="stylesheet" href="style.css"><script src="game.js"></script>'), true);
    assert.equal(hasLocalAssetReferences('<link href="/style.css" rel="stylesheet">'), true);
    assert.equal(hasLocalAssetReferences('<script src="https://example.com/game.js"></script><style>body{color:red}</style><script>start()</script>'), false);
    assert.equal(hasLocalAssetReferences('<!-- <script src="game.js"></script> -->'), false);
  });
  test("an unmatched backtick does not stop later math from rendering", () => {
    const formulas = (text: string) => splitMathText(text).filter((piece) => piece.formula !== undefined).map((piece) => piece.formula);
    assert.deepEqual(formulas("it's a ` typo, then $x^2$ and \\(y\\)"), ["x^2", "y"]);
    assert.deepEqual(formulas("``` unclosed fence $a$"), ["a"]);
    assert.deepEqual(formulas("`$x$` stays code, $y$ renders"), ["y"]);
    assert.equal(splitMathText("a ` b $c$ d").map((piece) => piece.raw).join(""), "a ` b $c$ d");
  });
  test("HTML fences labelled htm, xhtml or html5 are detected; other languages are not", () => {
    for (const label of ["htm", "xhtml", "html5", "HTML", ""]) {
      assert.ok(splitHtmlResponse(`Here:\n\`\`\`${label}\n<canvas id="c"></canvas>\n\`\`\`\nDone`)?.html.includes("<canvas"), label);
    }
    assert.equal(extractHtmlDocument("```js\nel.innerHTML = '<script>x()</script>';\n```"), null);
  });
  test("run settings restore with safe defaults and drop invalid limits", () => {
    assert.deepEqual(restoreRunSettings(undefined), { background: true, notifyBrowser: false });
    assert.deepEqual(restoreRunSettings({ background: false, notifyBrowser: true, maxCostUsd: 2.5, maxModelCalls: 40, maxDurationMinutes: 90, webhookUrl: "https://hooks.example.com/x" }),
      { background: false, notifyBrowser: true, maxCostUsd: 2.5, maxModelCalls: 40, maxDurationMinutes: 90, webhookUrl: "https://hooks.example.com/x" });
    assert.deepEqual(restoreRunSettings({ maxCostUsd: -1, maxModelCalls: 1.5, maxDurationMinutes: 99_999_999, webhookUrl: "http://insecure.example.com", background: "yes" }),
      { background: true, notifyBrowser: false });
  });
  test("pending background runs survive a reload only when well formed", () => {
    const state = initialState();
    state.conversations = [
      { id: "a", title: "A", modelId: "", pipelineId: null, system: "", historyLimit: 40, messages: [], pendingRun: { runId: "11111111-2222-4333-8444-555555555555", startedAt: 5, pipelineName: "P" } },
      { id: "b", title: "B", modelId: "", pipelineId: null, system: "", historyLimit: 40, messages: [], pendingRun: { runId: "../bad", startedAt: 5, pipelineName: "P" } },
    ];
    const restored = restoreState(serializeState(state));
    assert.deepEqual(restored.conversations[0].pendingRun, { runId: "11111111-2222-4333-8444-555555555555", startedAt: 5, pipelineName: "P" });
    assert.equal("pendingRun" in restored.conversations[1], false);
    assert.equal(restored.runSettings.background, true);
  });
  test("workspace exports omit model keys without changing local persistence", () => {
    const state = initialState();
    state.models = [{ id: "m", name: "m", model: "m", baseUrl: "https://example.com/v1", contextWindow: 8192, apiKey: "test-secret" }];
    assert.ok(serializeState(state).includes("test-secret"));
    assert.ok(!serializeState(state, false).includes("test-secret"));
  });
  test("nested fan-in waits for all distinct sources", async () => {
    const g = graph([node("S", "start"), ...["Split", "A", "B", "C", "Join"].map((id) => node(id, "variable")), node("O", "output")], [
      ["S", "C", "out"], ["S", "Split", "out"], ["Split", "A", "out"], ["Split", "B", "out"],
      ["A", "Join", "out"], ["B", "Join", "out"], ["C", "Join", "out"], ["Join", "O", "out"],
    ]);
    const events = await collect(g);
    assert.equal(events.at(-1)?.type, "complete");
    const result = events.at(-1)?.output ?? "";
    for (const label of ["(A)", "(B)", "(C)"]) assert.ok(result.includes(label));
  });
  test("exclusive condition routes to the same block do not wait for both ports", async () => {
    const g = graph([node("S", "start"), { ...node("C", "condition"), condition: "equals", value: "seed" }, node("J", "variable"), node("O", "output")], [
      ["S", "C", "out"], ["C", "J", "pass"], ["C", "J", "fail"], ["J", "O", "out"],
    ]);
    assert.equal((await collect(g)).at(-1)?.output, "seed");
  });
  test("cycle classification starts at Start regardless of node order", () => {
    const nodes = [node("S", "start"), node("A", "variable"), node("B", "variable")];
    const g = graph(nodes, [["S", "A", "out"], ["A", "B", "out"], ["B", "A", "out"]]);
    assert.deepEqual([...backEdges(g)], [...backEdges({ ...g, nodes: [nodes[2], nodes[0], nodes[1]] })]);
  });
  test("blank completions and dangerous regex patterns fail closed", () => {
    assert.throws(() => validateCompletion({ text: " " }));
    assert.ok(checkInputProblems("regex", "(a+)+$"));
    assert.equal(checkInputProblems("regex", "^a.c$"), null);
  });
  test("provider rejects length-truncated replies and discovers models from a completion URL", async () => {
    const paths: string[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url ?? "");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(request.url === "/v1/models"
        ? { data: [{ id: "fixture" }] }
        : { choices: [{ finish_reason: "length", message: { content: "partial" } }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
      const signal = new AbortController().signal;
      await assert.rejects(createComplete({ allowLoopback: true })({ id: "m", name: "m", model: "m", baseUrl, contextWindow: 8192 }, [{ role: "user", content: "test" }], 64, signal), /incomplete-completion/);
      assert.equal((await discoverOpenAIModels({ baseUrl }, signal, { allowLoopback: true }))[0].id, "fixture");
      assert.deepEqual(paths, ["/v1/chat/completions", "/v1/models"]);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });
  test("HTML fences beat prose mentions and recent artifact updates survive eviction", () => {
    assert.equal(extractHtmlDocument("Use <!doctype html>\n```html\n<html><body>ok</body></html>\n```"), "<html><body>ok</body></html>");
    let artifacts = initialState().artifacts;
    for (let i = 0; i < 20; i++) artifacts = saveArtifact(artifacts, { conversationId: String(i), title: String(i), kind: "text", text: "old" }).artifacts;
    artifacts = saveArtifact(artifacts, { conversationId: "0", title: "0", kind: "text", text: "new" }).artifacts;
    artifacts = saveArtifact(artifacts, { conversationId: "20", title: "20", kind: "text", text: "new" }).artifacts;
    assert.ok(artifacts.some((artifact) => artifact.conversationId === "0"));
  });
  test("HTML file cards retain surrounding prose and the exact detected document", () => {
    assert.deepEqual(splitHtmlResponse("Before\n```html\n<html><body>ok</body></html>\n```\nAfter"), {
      before: "Before", html: "<html><body>ok</body></html>", after: "After",
    });
    assert.equal(splitHtmlResponse("```python\nprint('<html>')\n```"), null);
  });
}
