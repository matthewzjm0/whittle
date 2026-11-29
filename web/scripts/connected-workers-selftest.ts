import assert from "node:assert/strict";
import { runPipeline } from "../lib/pipeline/runner";
import { validateGraph } from "../lib/pipeline/validation";
import { handlePipelineRequest } from "../lib/pipeline/http";
import type { Complete, PipelineGraph, PipelineNode, StudioModel } from "../lib/pipeline/types";

const model: StudioModel = { id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 8192 };
const node = (id: string, type: PipelineNode["type"], fields: Partial<PipelineNode> = {}): PipelineNode => ({ id, label: id, type, x: 0, y: 0, ...fields });
const graph: PipelineGraph = {
  nodes: [node("s", "start"), node("leader", "model", { modelId: "m", modelMode: "orchestrator" }),
    node("w1", "model", { modelId: "m", modelMode: "worker" }), node("w2", "model", { modelId: "m", modelMode: "worker" }),
    node("merge", "model", { modelId: "m", modelMode: "assembler" }), node("o", "output")],
  edges: [["s", "leader"], ["leader", "w1"], ["leader", "w2"], ["w1", "merge"], ["w2", "merge"], ["merge", "o"]]
    .map(([from, to], index) => ({ id: String(index), from, to, port: "out" })),
};
async function collect(complete: Complete) {
  const events = [];
  for await (const event of runPipeline({ graph, models: [model], input: "original objective", maxOutputTokens: 128, complete })) events.push(event);
  return events;
}

export function registerConnectedWorkerTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("orchestrator assigns directly connected workers and executes them concurrently before assembly", async () => {
    assert.deepEqual(validateGraph(graph, [model]), []);
    let calls = 0; let active = 0; let peak = 0;
    const workerInputs: string[] = [];
    const actualMessages = new Map<string, unknown>();
    const complete: Complete = async (_model, messages) => {
      calls++;
      const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
      if (system.includes("You are the orchestrator")) {
        assert.ok(system.includes('"workerId":"w1"') && system.includes('"workerId":"w2"'));
        return { text: JSON.stringify({ tasks: [{ workerId: "w1", task: "first task" }, { workerId: "w2", task: "second task" }] }) };
      }
      if (system.includes("Complete your assigned task")) {
        const body = JSON.parse(messages.at(-1)!.content);
        actualMessages.set(body.task, messages);
        assert.equal(body.originalInput, "original objective");
        workerInputs.push(body.task);
        active++; peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active--;
        return { text: `result for ${body.task}` };
      }
      assert.match(messages.at(-1)!.content, /result for first task/);
      assert.match(messages.at(-1)!.content, /result for second task/);
      assert.ok(messages.some((message) => message.role === "user" && message.content.includes("Original pipeline request:\noriginal objective")));
      assert.match(system, /one complete runnable HTML document/);
      return { text: "combined result" };
    };
    const events = await collect(complete);
    assert.equal(peak, 2);
    assert.deepEqual(workerInputs.sort(), ["first task", "second task"]);
    assert.equal(calls, 4);
    assert.equal(events.at(-1)?.output, "combined result");
    assert.equal(events.filter((event) => event.type === "node-start" && event.nodeId === "w1").length, 1);
    assert.equal(events.filter((event) => event.type === "node-start" && event.nodeId === "merge").length, 1);
    for (const [workerId, task] of [["w1", "first task"], ["w2", "second task"]]) {
      const inputIndex = events.findIndex((event) => event.type === "worker-input" && event.nodeId === workerId);
      const startIndex = events.findIndex((event) => event.type === "node-start" && event.nodeId === workerId);
      assert.ok(inputIndex >= 0 && inputIndex < startIndex);
      assert.equal(events[inputIndex].assignment, task);
      assert.deepEqual(events[inputIndex].messages, actualMessages.get(task));
    }
  });
  test("assembler receives all three distinct worker outputs and the original request", async () => {
    const three: PipelineGraph = {
      nodes: [...graph.nodes, node("w3", "model", { modelId: "m", modelMode: "worker" })],
      edges: [...graph.edges, { id: "third-in", from: "leader", to: "w3", port: "out" }, { id: "third-out", from: "w3", to: "merge", port: "out" }],
    };
    const events = [];
    let assemblyCalls = 0;
    const complete: Complete = async (_model, messages) => {
      const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
      if (system.includes("You are the orchestrator")) return { text: JSON.stringify({ tasks: ["w1", "w2", "w3"].map((workerId) => ({ workerId, task: `task-${workerId}` })) }) };
      if (system.includes("Complete your assigned task")) return { text: `deliverable-${JSON.parse(messages.at(-1)!.content).task}` };
      assemblyCalls++;
      assert.ok(messages.some((message) => message.content.includes("Original pipeline request:\nBuild the complete game")));
      for (const id of ["w1", "w2", "w3"]) assert.match(messages.at(-1)!.content, new RegExp(`deliverable-task-${id}`));
      return { text: "assembled" };
    };
    for await (const event of runPipeline({ graph: three, models: [model], input: "Build the complete game", maxOutputTokens: 128, complete })) events.push(event);
    assert.equal(assemblyCalls, 1);
    assert.equal(events.at(-1)?.output, "assembled");
  });
  test("orchestrators reject missing or duplicate worker assignments without starting workers", async () => {
    let calls = 0;
    const events = await collect(async () => { calls++; return { text: '{"tasks":[{"workerId":"w1","task":"one"},{"workerId":"w1","task":"two"}]}' }; });
    assert.equal(calls, 1);
    assert.equal(events.some((event) => event.type === "worker-input"), false);
    assert.match(events.at(-1)?.error ?? "", /invalid plan/i);
  });
  test("invalid orchestrator and worker wiring is rejected", () => {
    const wrong = { ...graph, nodes: graph.nodes.map((item) => item.id === "w2" ? { ...item, modelMode: "single" as const } : item) };
    assert.ok(validateGraph(wrong, [model]).some((error) => error.includes("Worker blocks only")));
    const missing = { ...graph, edges: [...graph.edges, { id: "extra", from: "s", to: "w1", port: "out" as const }] };
    assert.ok(validateGraph(missing, [model]).some((error) => error.includes("exactly one Orchestrator")));
  });
  test("worker failure aborts its siblings and never invokes the assembler", async () => {
    let aborted = false; let assemblyCalls = 0;
    const events = await collect(async (_model, messages, _max, signal) => {
      const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
      if (system.includes("You are the orchestrator")) return { text: JSON.stringify({ tasks: [{ workerId: "w1", task: "fail" }, { workerId: "w2", task: "wait" }] }) };
      if (system.includes("Complete your assigned task")) {
        const task = JSON.parse(messages.at(-1)!.content).task;
        if (task === "fail") throw new Error("worker failed");
        return await new Promise((_resolve, reject) => {
          if (signal.aborted) { aborted = true; reject(new Error("cancelled")); return; }
          signal.addEventListener("abort", () => { aborted = true; reject(new Error("cancelled")); }, { once: true });
        });
      }
      assemblyCalls++; return { text: "unexpected" };
    });
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(aborted, true);
    assert.equal(assemblyCalls, 0);
  });
  test("HTTP execution refuses legacy internal-worker blocks", async () => {
    const legacy: PipelineGraph = {
      nodes: [node("s", "start"), node("old", "delegated", { modelId: "m", workerModelIds: ["m"], maxWorkers: 1 }), node("o", "output")],
      edges: [{ id: "a", from: "s", to: "old", port: "out" }, { id: "b", from: "old", to: "o", port: "out" }],
    };
    let invoked = false;
    const response = await handlePipelineRequest(new Request("http://localhost/api/pipeline", {
      method: "POST", headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ mode: "pipeline", graph: legacy, models: [model], input: "test", maxOutputTokens: 128 }),
    }), async () => { invoked = true; return { text: "unexpected" }; });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Legacy Team blocks cannot run/);
    assert.equal(invoked, false);
  });
}
