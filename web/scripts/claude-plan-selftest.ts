import assert from "node:assert/strict";
import { autoLayout, blocksOverlap } from "../components/pipeline/auto-layout";
import { claudeModelFor, openInWhittleUrl, pipelineDiagram, planForClaude } from "../cli/mcp/claude-plan";
import type { PipelineEdge, PipelineGraph, StudioModel } from "../lib/pipeline/types";

export function registerClaudePlanTests(test: (name: string, run: () => void | Promise<void>) => void) {
  const gpt: StudioModel = { id: "gpt", name: "OpenAI: GPT-6.1 Terra", model: "openai/gpt-6.1-terra", baseUrl: "https://openrouter.ai/api/v1", contextWindow: 1000 };
  const ling: StudioModel = { id: "ling", name: "Ling 3.0 Flash", model: "inclusionai/ling-3.0-flash", baseUrl: "https://openrouter.ai/api/v1", contextWindow: 1000 };
  const opus: StudioModel = { id: "opus", name: "Claude Opus", model: "claude-opus-5-5", baseUrl: "https://api.anthropic.com", contextWindow: 1000, api: "anthropic" };

  test("claude plan maps models: Anthropic keeps its family, others swap by role", () => {
    assert.deepEqual(claudeModelFor(opus, "single"), { model: "opus", swapped: false });
    assert.deepEqual(claudeModelFor(ling, "worker"), { model: "haiku", swapped: true });
    assert.deepEqual(claudeModelFor(gpt, "orchestrator"), { model: "sonnet", swapped: true });
    assert.deepEqual(claudeModelFor(undefined, "single"), { model: "sonnet", swapped: true });
  });

  test("claude plan orders a fan-out pipeline and keeps check loops as next edges", () => {
    const graph: PipelineGraph = {
      nodes: [
        { id: "out", type: "output", x: 9, y: 0, label: "Output" },
        { id: "asm", type: "model", modelMode: "assembler", modelId: "opus", x: 6, y: 0, label: "Assembler" },
        { id: "w2", type: "model", modelMode: "worker", modelId: "ling", x: 4, y: 2, label: "Worker B" },
        { id: "w1", type: "model", modelMode: "worker", modelId: "ling", x: 4, y: 1, label: "Worker A" },
        { id: "orch", type: "model", modelMode: "orchestrator", modelId: "gpt", prompt: "Split it", x: 2, y: 0, label: "Lead" },
        { id: "chk", type: "check", checkOperator: "non-empty", x: 7, y: 0, label: "Check" },
        { id: "start", type: "start", x: 0, y: 0, label: "Start" },
        { id: "loose", type: "variable", x: 0, y: 9, label: "Loose" },
      ],
      edges: [
        { id: "e1", from: "start", to: "orch", port: "out" },
        { id: "e2", from: "orch", to: "w1", port: "out" },
        { id: "e3", from: "orch", to: "w2", port: "out" },
        { id: "e4", from: "w1", to: "asm", port: "out" },
        { id: "e5", from: "w2", to: "asm", port: "out" },
        { id: "e6", from: "asm", to: "chk", port: "out" },
        { id: "e7", from: "chk", to: "out", port: "pass" },
        { id: "e8", from: "chk", to: "asm", port: "fail" },
      ],
    };
    const plan = planForClaude({ name: "P", input: "hi", graph, models: [gpt, ling, opus], customBlocks: [] });
    assert.deepEqual(plan.steps.map((step) => step.id), ["start", "orch", "w1", "w2", "asm", "chk", "out"]);
    const asm = plan.steps.find((step) => step.id === "asm")!;
    assert.deepEqual(asm.inputs, ["w1", "w2"]);
    assert.equal(asm.claude_model, "opus");
    assert.equal(asm.swapped, false);
    assert.deepEqual(plan.steps.find((step) => step.id === "chk")!.next, { pass: ["out"], fail: ["asm"] });
    assert.equal(plan.steps.find((step) => step.id === "orch")!.instructions, "Split it");
    assert.equal(plan.swaps.length, 3);
    assert.ok(plan.unsupported.some((line) => line.startsWith("Loose")));
  });

  test("claude plan never passes HTTP header or auth values on", () => {
    const graph: PipelineGraph = {
      nodes: [{ id: "start", type: "start", x: 0, y: 0, label: "Start" }, { id: "h", type: "custom", customBlockId: "b", x: 1, y: 0, label: "Call" }],
      edges: [{ id: "e", from: "start", to: "h", port: "out" }],
    };
    const plan = planForClaude({ name: "P", input: "", graph, models: [], customBlocks: [{ id: "b", name: "API", apiKey: "secret", action: { kind: "http", method: "GET", url: "https://x.example", headers: { "X-Token": "secret" }, authHeader: "Authorization" } }] });
    assert.doesNotMatch(JSON.stringify(plan), /secret|X-Token|Authorization/);
  });

  test("pipeline diagram shows parallel workers, the join and check branches", () => {
    const graph: PipelineGraph = {
      nodes: [
        { id: "s", type: "start", x: 0, y: 0, label: "Start" },
        { id: "o", type: "model", modelMode: "orchestrator", modelId: "gpt", x: 1, y: 0, label: "Lead" },
        { id: "w1", type: "model", modelMode: "worker", modelId: "ling", x: 2, y: 0, label: "W1" },
        { id: "w2", type: "model", modelMode: "worker", modelId: "ling", x: 2, y: 1, label: "W2" },
        { id: "a", type: "model", modelMode: "assembler", modelId: "gpt", x: 3, y: 0, label: "Assemble" },
        { id: "c", type: "check", x: 4, y: 0, label: "Check" },
        { id: "out", type: "output", x: 5, y: 0, label: "Output" },
      ],
      edges: [["s", "o"], ["o", "w1"], ["o", "w2"], ["w1", "a"], ["w2", "a"], ["a", "c"]].map(([from, to], i) => ({ id: `e${i}`, from, to, port: "out" as PipelineEdge["port"] }))
        .concat([{ id: "p", from: "c", to: "out", port: "pass" as const }, { id: "f", from: "c", to: "a", port: "fail" as const }]),
    };
    const diagram = pipelineDiagram(planForClaude({ name: "P", input: "", graph, models: [gpt, ling], customBlocks: [] }));
    assert.match(diagram, /^Start\n {3}↓\nLead \(orchestrator · OpenAI: GPT-6\.1 Terra\)\n {3}↓ 2 in parallel\n├─ W1 \(worker · Ling 3\.0 Flash\)\n└─ W2/);
    assert.match(diagram, / {3}↓ joins\nAssemble/);
    assert.match(diagram, /Check: pass → Output; fail → Assemble/);
  });

  test("open-in-Whittle links encode the file name and honour WHITTLE_WEB_URL", () => {
    assert.equal(openInWhittleUrl("My pipeline.whittle.json", {}), "http://localhost:3000/builder?open=My%20pipeline.whittle.json");
    assert.equal(openInWhittleUrl("a&b.whittle.json", { WHITTLE_WEB_URL: "http://mini:3000/" }), "http://mini:3000/builder?open=a%26b.whittle.json");
  });
}

export function registerAutoLayoutTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("auto layout spreads stacked blocks by depth and leaves no overlaps", () => {
    const graph: PipelineGraph = {
      nodes: ["s", "o", "w1", "w2", "a", "out"].map((id, i) => ({ id, type: id === "s" ? "start" : id === "out" ? "output" : "model", x: i, y: 0, label: id })),
      edges: [["s", "o"], ["o", "w1"], ["o", "w2"], ["w1", "a"], ["w2", "a"], ["a", "out"], ["a", "o"]].map(([from, to], i) => ({ id: `e${i}`, from, to, port: "out" as const })),
    };
    assert.equal(blocksOverlap(graph), true);
    const laid = autoLayout(graph);
    assert.equal(blocksOverlap(laid), false);
    const x = (id: string) => laid.nodes.find((node) => node.id === id)!.x;
    assert.ok(x("s") < x("o") && x("o") < x("w1") && x("w1") === x("w2") && x("w2") < x("a") && x("a") < x("out"));
  });
}
