// Agent block coverage: bounded tool loop, budgets, error text, cancellation, graph validation,
// usage aggregation, and the pre-run estimate. Offline: the model is a scripted fake and tool
// execution is either a real workspace tool set on a temporary directory or a small stub.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateRunCost, LIMITS, runPipeline } from "../lib/pipeline";
import type {
  AgentTools, Complete, CompletionResult, Message, PipelineEvent, PipelineGraph, PipelineNode,
  ReasoningEffort, StudioModel, ToolSpec,
} from "../lib/pipeline/types";
import { checkAbort, DEFAULT_AGENT_STEPS, PipelineError } from "../lib/pipeline/limits";
import { validateGraphIssues } from "../lib/pipeline/validation";
import { reachableModelCalls } from "../lib/pipeline/reach";
import { createWorkspaceTools } from "../lib/pipeline/tools";
import { runAgentLoop } from "../lib/pipeline/agent";

type AgentStepEventShape = { type: "node-iteration"; nodeId: string; branchId?: string; iteration: number; tool?: string };
type SeenCall = { messages: Message[]; tools: ToolSpec[] | undefined; effort: ReasoningEffort | undefined; modelId: string; maxOutputTokens: number };

const model: StudioModel = {
  id: "m", name: "m", model: "agent-model", baseUrl: "https://api.example.com/v1",
  contextWindow: 131_072, inputCostPerMillion: 1, outputCostPerMillion: 2,
};

const node = (id: string, type: PipelineNode["type"], fields: Partial<PipelineNode> = {}): PipelineNode =>
  ({ id, type, x: 0, y: 0, label: id, ...fields });
const chain = (...nodes: PipelineNode[]): PipelineGraph => ({
  nodes,
  edges: nodes.slice(1).map((item, i) => ({ id: `e${i}`, from: nodes[i].id, to: item.id, port: "out" })),
});
const agentGraph = (fields: Partial<PipelineNode> = {}): PipelineGraph => chain(
  node("s", "start"), node("a", "agent", { modelId: model.id, ...fields }), node("o", "output"),
);

const readSpec: ToolSpec = {
  name: "read_file",
  description: "Read a text file.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};
const stubTools = (execute: AgentTools["execute"], specs: ToolSpec[] = [readSpec]): AgentTools => ({ specs, execute });

/** Scripted Complete: records each call, aborts when asked, then replays the queue. */
function scriptedComplete(script: CompletionResult[], seen: SeenCall[] = []): Complete {
  return async (used, messages, maxOutputTokens, signal, effort, tools): Promise<CompletionResult> => {
    seen.push({ messages: messages.map((message) => ({ ...message })), tools, effort, modelId: used.id, maxOutputTokens });
    checkAbort(signal);
    const next = script.shift();
    if (!next) throw new PipelineError("response");
    return next;
  };
}

async function collectAgent(
  graph: PipelineGraph,
  options: { complete: Complete; agentTools?: AgentTools; models?: StudioModel[]; signal?: AbortSignal },
): Promise<PipelineEvent[]> {
  const events: PipelineEvent[] = [];
  for await (const event of runPipeline({
    graph, models: options.models ?? [model], input: "seed", maxOutputTokens: 64, complete: options.complete,
    ...(options.agentTools ? { agentTools: options.agentTools } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })) events.push(event);
  return events;
}

async function withWorkspace(run: (tools: AgentTools) => Promise<void>): Promise<void> {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pipeline-agent-")));
  const root = path.join(base, "work");
  mkdirSync(root);
  writeFileSync(path.join(root, "a.txt"), "hello");
  const tools = await createWorkspaceTools({ root });
  try { await run(tools); } finally { rmSync(base, { recursive: true, force: true }); }
}

const drain = async (generator: AsyncGenerator<AgentStepEventShape, { output: string; completions: CompletionResult[]; iterations: number }>) => {
  const events: AgentStepEventShape[] = [];
  let value: { output: string; completions: CompletionResult[]; iterations: number } | undefined;
  for (;;) {
    const next = await generator.next();
    if (next.done) { value = next.value; break; }
    events.push(next.value);
  }
  return { events, value };
};

const loopRejects = (maxSteps: number, specs?: ToolSpec[]) => (async () => {
  const discard: AgentStepEventShape[] = [];
  for await (const event of runAgentLoop({
    nodeId: "a", branchId: "1", model, systemPrompt: "", input: "x",
    specs: specs ?? [readSpec], execute: async () => "ok", maxSteps, maxOutputTokens: 64,
    complete: async () => { throw new PipelineError("response"); },
    signal: new AbortController().signal,
  })) discard.push(event);
});

export function registerAgentLoopTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("agent loop calls real workspace tools, then replies with aggregated usage", async () => {
    await withWorkspace(async (tools) => {
      const script: CompletionResult[] = [
        { text: "", toolCalls: [{ id: "call_1", name: "read_file", arguments: "{\"path\":\"a.txt\"}" }], usage: { input: 10, output: 4 } },
        { text: "The file says hello.", usage: { input: 22, output: 9 } },
      ];
      const seen: SeenCall[] = [];
      const graph = agentGraph({ prompt: "Work carefully." });
      const events = await collectAgent(graph, { complete: scriptedComplete(script, seen), agentTools: tools });

      const iterationEvents = events.filter((event): event is { type: "node-iteration"; nodeId: string; iteration: number; tool?: string; output?: string; usage?: never } => event.type === "node-iteration");
      assert.deepEqual(iterationEvents, [
        { type: "node-iteration", nodeId: "a", iteration: 1 },
        { type: "node-iteration", nodeId: "a", iteration: 1, tool: "read_file" },
        { type: "node-iteration", nodeId: "a", iteration: 2 },
      ]);
      const agentComplete = events.find((event) => event.type === "node-complete" && event.nodeId === "a");
      assert.deepEqual(agentComplete, { type: "node-complete", nodeId: "a", output: "The file says hello.", usage: { input: 32, output: 13 } });
      assert.deepEqual(events.at(-1), { type: "complete", output: "The file says hello.", usage: { input: 32, output: 13 } });

      assert.equal(seen.length, 2);
      assert.deepEqual(seen[0].messages[0], { role: "system", content: "Work carefully." });
      assert.deepEqual(seen[0].messages[1], { role: "user", content: "seed" });
      assert.deepEqual(seen[0].tools?.map((tool) => tool.name), ["read_file", "list_files", "write_file", "edit_file"]);
      assert.equal(seen[0].modelId, "m");
      assert.deepEqual(seen[1].messages[0], { role: "system", content: "Work carefully." });
      assert.deepEqual(seen[1].messages[1], { role: "user", content: "seed" });
      assert.deepEqual(seen[1].messages[2], { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "read_file", arguments: "{\"path\":\"a.txt\"}" }] });
      assert.deepEqual(seen[1].messages[3], { role: "tool", toolCallId: "call_1", content: "hello" });
    });
  });

  test("exceeding the agent budget fails the run explicitly; the unset budget defaults to 24", async () => {
    const alwaysTool = (count: number): CompletionResult[] =>
      Array.from({ length: count }, () => ({ text: "", toolCalls: [{ id: "call_1", name: "list_files", arguments: "{}" }] }));

    const seen: SeenCall[] = [];
    const events = await collectAgent(agentGraph({ maxSteps: 2 }), {
      complete: scriptedComplete([...alwaysTool(6)], seen), agentTools: stubTools(async () => "ok"),
    });
    assert.equal(seen.length, 2);
    assert.deepEqual(events.at(-1), { type: "error", nodeId: "a", error: "The agent did not produce a final answer within its step budget." });

    const defaultSeen: SeenCall[] = [];
    const defaultEvents = await collectAgent(agentGraph(), {
      complete: scriptedComplete([...alwaysTool(40)], defaultSeen), agentTools: stubTools(async () => "ok"),
    });
    assert.equal(defaultSeen.length, DEFAULT_AGENT_STEPS);
    assert.deepEqual(defaultEvents.at(-1), { type: "error", nodeId: "a", error: "The agent did not produce a final answer within its step budget." });
  });

  test("tool failures return error text to the model instead of stopping the block", async () => {
    // Unknown tool names come back from the workspace executor as "Error: unknown tool".
    await withWorkspace(async (tools) => {
      const seen: SeenCall[] = [];
      const events = await collectAgent(agentGraph(), {
        complete: scriptedComplete([
          { text: "", toolCalls: [{ id: "call_1", name: "no_such_tool", arguments: "{}" }] },
          { text: "Recovered from the tool error." },
        ], seen), agentTools: tools,
      });
      assert.deepEqual(seen[1].messages[2], { role: "tool", toolCallId: "call_1", content: await tools.execute({ id: "call_1", name: "no_such_tool", arguments: "{}" }, new AbortController().signal) });
      assert.match(seen[1].messages[2].content, /^Error: unknown tool/);
      assert.deepEqual(events.at(-1), { type: "complete", output: "Recovered from the tool error." });
    });

    // A tool executor crash is equally turned into model-visible error text.
    const seen: SeenCall[] = [];
    const events = await collectAgent(agentGraph(), {
      complete: scriptedComplete([
        { text: "", toolCalls: [{ id: "call_1", name: "read_file", arguments: "{}" }] },
        { text: "Handled the crash." },
      ], seen), agentTools: stubTools(async () => { throw new Error("tool blew up"); }),
    });
    assert.deepEqual(seen[1].messages[2], { role: "tool", toolCallId: "call_1", content: "Error: the tool failed unexpectedly." });
    assert.deepEqual(events.at(-1), { type: "complete", output: "Handled the crash." });
  });

  test("cancellation stops the agent block without a follow-up model call", async () => {
    // The executor raises "cancelled": the abort must not consume a second model call.
    const seen: SeenCall[] = [];
    const events = await collectAgent(agentGraph({ maxSteps: 4 }), {
      complete: scriptedComplete([
        { text: "", toolCalls: [{ id: "call_1", name: "read_file", arguments: "{}" }] },
        { text: "" },
      ], seen), agentTools: stubTools(async () => { throw new PipelineError("cancelled"); }),
      signal: new AbortController().signal,
    });
    assert.equal(seen.length, 1);
    assert.deepEqual(events.at(-1), { type: "error", nodeId: "a", error: "Request cancelled." });
  });

  test("abort raised mid-tool yields the histories' cancellation and never a final answer", async () => {
    const hanging: AgentTools = {
      specs: [readSpec],
      execute: (_call, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new PipelineError("cancelled")), { once: true });
      }),
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 150);
    try {
      const seen: SeenCall[] = [];
      const events = await collectAgent(agentGraph({ maxSteps: 4 }), {
        complete: scriptedComplete([{ text: "", toolCalls: [{ id: "call_1", name: "read_file", arguments: "{}" }] }], seen),
        agentTools: hanging, signal: controller.signal,
      });
      assert.equal(seen.length, 1);
      assert.deepEqual(events.at(-1), { type: "error", nodeId: "a", error: "Request cancelled." });
    } finally { clearTimeout(timer); }
  });

  test("oversized context is rejected before the first model call in the loop", async () => {
    const seen: SeenCall[] = [];
    await assert.rejects(drain(runAgentLoop({
      nodeId: "a", branchId: "1", model: { ...model, contextWindow: 64 }, systemPrompt: "", input: "x",
      specs: [readSpec], execute: async () => "ok", maxSteps: 4, maxOutputTokens: 64,
      complete: scriptedComplete([{ text: "never" }], seen), signal: new AbortController().signal,
    })), { code: "context" });
    assert.equal(seen.length, 0);
  });

  test("the runner refuses agent blocks when workspace tools are unavailable", async () => {
    const seen: SeenCall[] = [];
    const events = await collectAgent(agentGraph(), { complete: scriptedComplete([{ text: "no" }], seen) });
    assert.deepEqual(events.at(-1), { type: "error", nodeId: "a", error: "Agent tools are not available on this server." });
    assert.equal(seen.length, 0);
  });

  test("graph validation covers agent nodes: missing model, bounded maxSteps, and agent-only field", () => {
    assert.ok(validateGraphIssues(agentGraph(), [model]).length === 0);
    assert.ok(validateGraphIssues(chain(node("s", "start"), node("a", "agent"), node("o", "output")), [model]).some((issue) => issue.code === "agent-missing"));
    for (const bad of [0, -1, 1.5, LIMITS.agentMaxSteps + 1, "4" as unknown as number]) {
      assert.ok(validateGraphIssues(agentGraph({ maxSteps: bad }), [model]).some((issue) => issue.code === "node-fields"), String(bad));
    }
    const modelWithSteps = chain(node("s", "start"), node("m", "model", { modelId: model.id, maxSteps: 4 }), node("o", "output"));
    // Model blocks now accept maxSteps (their tool-loop budget, like Agent blocks).
    assert.deepEqual(validateGraphIssues(modelWithSteps, [model]), []);
    const delegatedWithSteps = chain(node("s", "start"), node("d", "delegated", { modelId: model.id, workerModelIds: [model.id], maxSteps: 4 }), node("o", "output"));
    assert.ok(validateGraphIssues(delegatedWithSteps, [model]).some((issue) => issue.code === "node-fields"));
    assert.deepEqual(validateGraphIssues(agentGraph({ maxSteps: 1 }), [model]), []);
    assert.deepEqual(validateGraphIssues(agentGraph({ maxSteps: LIMITS.agentMaxSteps }), [model]), []);
  });

  test("pre-run estimate shows one seeded agent call and reachable calls report the agent role", () => {
    const estimate = estimateRunCost(agentGraph(), [], [model], "seed", 64);
    assert.equal(estimate.calls, 1);
    assert.equal(estimate.delegatedBlocks, 0);
    assert.equal(estimate.workerCalls, 0);
    assert.ok(estimate.inputTokens > 0);
    assert.ok(estimate.outputTokens > 0);
    assert.ok(estimate.usd !== undefined && estimate.usd > 0);

    const calls = reachableModelCalls(agentGraph(), [], [model]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].role, "Agent step");
    assert.equal(calls[0].modelId, "m");
  });

  test("runAgentLoop emits one step event per model call, includes branch and tool names, and validates bounds", async () => {
    const seen: SeenCall[] = [];
    const script: CompletionResult[] = [
      { text: "", toolCalls: [{ id: "call_1", name: "read_file", arguments: "{}" }] },
      { text: "", toolCalls: [{ id: "call_2", name: "read_file", arguments: "{}" }] },
      { text: "done" },
    ];
    const { events, value } = await drain(runAgentLoop({
      nodeId: "a", branchId: "1", model, systemPrompt: "Do the work.", input: "seed",
      specs: [readSpec], execute: async () => "result", maxSteps: LIMITS.agentMaxSteps, maxOutputTokens: 64,
      complete: scriptedComplete(script, seen), signal: new AbortController().signal,
    }));
    assert.deepEqual(events, [
      { type: "node-iteration", nodeId: "a", iteration: 1 },
      { type: "node-iteration", nodeId: "a", iteration: 1, tool: "read_file" },
      { type: "node-iteration", nodeId: "a", iteration: 2 },
      { type: "node-iteration", nodeId: "a", iteration: 2, tool: "read_file" },
      { type: "node-iteration", nodeId: "a", iteration: 3 },
    ]);
    assert.equal(value?.output, "done");
    assert.equal(value?.iterations, 3);
    assert.deepEqual(seen[0].messages[0], { role: "system", content: "Do the work." });
    assert.deepEqual(seen[1].messages.at(-1), { role: "tool", toolCallId: "call_1", content: "result" });
    assert.deepEqual(seen[2].messages.at(-1), { role: "tool", toolCallId: "call_2", content: "result" });
    assert.equal(seen[0].effort, undefined);
    assert.equal(seen[0].maxOutputTokens, 64);

    const branchEvents: AgentStepEventShape[] = [];
    for await (const event of runAgentLoop({
      nodeId: "a", branchId: "2", model, systemPrompt: "", input: "x",
      specs: [readSpec], execute: async () => "ok", maxSteps: 1, maxOutputTokens: 64,
      complete: scriptedComplete([{ text: "final" }]), signal: new AbortController().signal,
    })) branchEvents.push(event);
    assert.deepEqual(branchEvents, [{ type: "node-iteration", nodeId: "a", branchId: "2", iteration: 1 }]);

    await assert.rejects(loopRejects(0), { code: "request" });
    await assert.rejects(loopRejects(-1), { code: "request" });
    await assert.rejects(loopRejects(1.5), { code: "request" });
    await assert.rejects(loopRejects(LIMITS.agentMaxSteps + 1), { code: "request" });
    await assert.rejects(loopRejects(Number.NaN), { code: "request" });
    await assert.rejects(loopRejects(1, []), { code: "request" });
    await assert.rejects(loopRejects(1, [{ ...readSpec, name: "bad name" }]), { code: "request" });
  });
}
