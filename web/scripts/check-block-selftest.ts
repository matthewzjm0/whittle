// Check block coverage: pass routing, fail-loop retries bounded by maxCheckRetries, the
// retry-exhausted error, validation of check configuration (operators, targets, regex), loop
// allowance (cycles no longer rejected), and model-block output variables feeding later steps.
import assert from "node:assert/strict";
import { DEFAULT_CHECK_RETRIES, LIMITS, runPipeline } from "../lib/pipeline";
import type { CheckOperator } from "../lib/pipeline/check";
import { evaluateCheck } from "../lib/pipeline/check";
import type { Complete, CustomBlockDefinition, PipelineEvent, PipelineGraph, PipelineNode, StudioModel } from "../lib/pipeline/types";
import { validateGraphIssues } from "../lib/pipeline/validation";

const model: StudioModel = {
  id: "m", name: "m", model: "check-model", baseUrl: "https://api.example.com/v1", contextWindow: 8192,
};

const node = (id: string, type: PipelineNode["type"], fields: Partial<PipelineNode> = {}): PipelineNode =>
  ({ id, type, x: 0, y: 0, label: id, ...fields });

const collect = async (
  graph: PipelineGraph,
  options: { complete: Complete; maxCheckRetries?: number; customBlocks?: CustomBlockDefinition[] } = { complete: async () => ({ text: "" }) },
): Promise<PipelineEvent[]> => {
  const events: PipelineEvent[] = [];
  for await (const event of runPipeline({
    graph, models: [model], input: "seed", maxOutputTokens: 64, complete: options.complete,
    ...(options.maxCheckRetries === undefined ? {} : { maxCheckRetries: options.maxCheckRetries }),
    ...(options.customBlocks === undefined ? {} : { customBlocks: options.customBlocks }),
  })) events.push(event);
  return events;
};

/** Model that replays queued texts, then repeats the last one forever. */
function scriptedComplete(queue: string[]): { complete: Complete; calls: () => number } {
  let used = 0;
  const complete: Complete = async () => {
    const text = queue.length > 1 ? queue.shift()! : queue[0];
    used += 1;
    return { text, usage: { input: 1, output: 1 } };
  };
  return { complete, calls: () => used };
}

export function registerCheckBlockTests(test: (name: string, run: () => Promise<void> | void) => void): void {
  test("check passes route the value through the pass edge", async () => {
    const graph: PipelineGraph = {
      nodes: [node("s", "start"), node("m", "model", { modelId: model.id }), node("c", "check", { checkOperator: "contains", value: "good" }), node("o", "output")],
      edges: [
        { id: "e1", from: "s", to: "m", port: "out" },
        { id: "e2", from: "m", to: "c", port: "out" },
        { id: "e3", from: "c", to: "o", port: "pass" },
        { id: "e4", from: "c", to: "o", port: "fail" },
      ],
    };
    const events = await collect(graph, { complete: async () => ({ text: "a good answer" }) });
    assert.equal(events.some((event) => event.type === "complete" && event.output === "a good answer"), true);
    assert.equal(events.some((event) => event.type === "error"), false);
  });

  test("a failing check loops back and passes after the model improves", async () => {
    const script = scriptedComplete(["no", "no", "yes"]);
    const graph: PipelineGraph = {
      nodes: [node("s", "start"), node("m", "model", { modelId: model.id }), node("c", "check", { checkOperator: "equals", value: "yes" }), node("o", "output")],
      edges: [
        { id: "e1", from: "s", to: "m", port: "out" },
        { id: "e2", from: "m", to: "c", port: "out" },
        { id: "e3", from: "c", to: "o", port: "pass" },
        { id: "e4", from: "c", to: "m", port: "fail" },
      ],
    };
    const events = await collect(graph, { complete: script.complete, maxCheckRetries: 4 });
    assert.equal(script.calls() >= 3, true);
    assert.equal(events.some((event) => event.type === "complete" && event.output === "yes"), true);
    assert.equal(events.some((event) => event.type === "error"), false);
  });

  test("exhausted retries stop the run with the check error", async () => {
    const script = scriptedComplete(["no"]);
    const graph: PipelineGraph = {
      nodes: [node("s", "start"), node("m", "model", { modelId: model.id }), node("c", "check", { checkOperator: "equals", value: "yes" }), node("o", "output")],
      edges: [
        { id: "e1", from: "s", to: "m", port: "out" },
        { id: "e2", from: "m", to: "c", port: "out" },
        { id: "e3", from: "c", to: "o", port: "pass" },
        { id: "e4", from: "c", to: "m", port: "fail" },
      ],
    };
    const events = await collect(graph, { complete: script.complete, maxCheckRetries: 2 });
    const error = events.find((event) => event.type === "error");
    assert.ok(error);
    assert.match(error.error!, /failed on every retry/);
    // Two loops + the final failing pass = 3 executions of the check.
    assert.equal(script.calls(), 3);
  });

  test("loops without checks stop at the execution cap instead of hanging", async () => {
    // Start can never receive an edge, so a degenerate loop is a self-edge on an earlier block.
    const script = scriptedComplete(["text"]);
    const graph: PipelineGraph = {
      nodes: [node("s", "start"), node("m", "model", { modelId: model.id })],
      edges: [{ id: "e1", from: "s", to: "m", port: "out" }, { id: "e2", from: "m", to: "m", port: "out" }],
    };
    const events = await collect(graph, { complete: script.complete });
    const error = events.find((event) => event.type === "error");
    assert.ok(error);
    assert.match(error.error!, /execution or model-call limit/);
  });

  test("check configuration issues are reported as validation problems, and cycles are allowed", () => {
    const base: PipelineGraph = {
      nodes: [
        node("s", "start"), node("m", "model", { modelId: model.id, outputVariables: ["answer", "answer"] }),
        node("c", "check", { checkOperator: "var-equal", value: "count" }), node("o", "output"),
      ],
      edges: [
        { id: "e1", from: "s", to: "m", port: "out" },
        { id: "e2", from: "m", to: "c", port: "out" },
        { id: "e3", from: "c", to: "o", port: "pass" },
        { id: "e4", from: "c", to: "m", port: "fail" },
      ],
    };
    const problems = (graph: PipelineGraph) => validateGraphIssues(graph, [model]).map((issue) => issue.code);
    // The loop itself is fine now; duplicate variable names are structural errors.
    assert.deepEqual(problems(base), ["node-fields"]);
    assert.deepEqual(probes({
      operator: "regex" as CheckOperator, target: "([unclosed",
    }), ["check-incomplete"]);
    assert.deepEqual(probes({ operator: "number-gt" as CheckOperator, target: undefined }), ["check-incomplete"]);
    assert.deepEqual(probes({ operator: "var-equal" as CheckOperator, target: "5x" }), ["check-incomplete"]);
    assert.deepEqual(probes({ operator: "contains" as CheckOperator, target: "ok" }), []);

    function probes(fields: { operator: unknown; target: string | undefined }): string[] {
      const graph: PipelineGraph = {
        nodes: [node("s", "start"), node("c", "check", { checkOperator: fields.operator as PipelineNode["checkOperator"], value: fields.target }), node("o", "output")],
        edges: [
          { id: "e1", from: "s", to: "c", port: "out" },
          { id: "e2", from: "c", to: "o", port: "pass" },
          { id: "e3", from: "c", to: "o", port: "fail" },
        ],
      };
      return problems(graph);
    }
  });

  test("model output variables are readable by later templates", async () => {
    const graph: PipelineGraph = {
      nodes: [
        node("s", "start"), node("m", "model", { modelId: model.id, outputVariables: ["answer"] }),
        node("o", "output", { prompt: "Answer was {{answer}}" }),
      ],
      edges: [
        { id: "e1", from: "s", to: "m", port: "out" },
        { id: "e2", from: "m", to: "o", port: "out" },
      ],
    };
    const events = await collect(graph, { complete: async () => ({ text: "final text" }) });
    assert.equal(events.some((event) => event.type === "complete" && event.output === "Answer was final text"), true);
  });

  test("variable-greater comparison uses stored variables against the incoming value", () => {
    const variables = new Map([["tries", "2"]]);
    assert.equal(evaluateCheck("var-gt", "tries", "1", variables), true);
    assert.equal(evaluateCheck("var-lt", "tries", "5", variables), true);
    assert.equal(evaluateCheck("var-equal", "tries", "2", variables), true);
    assert.equal(evaluateCheck("var-equal", "tries", "1", variables), false);
    // Non-numeric sides always fail numeric comparisons.
    assert.equal(evaluateCheck("var-gt", "tries", "abc", variables), false);
    assert.equal(evaluateCheck("number-gt", "3", "4", variables), true);
    assert.equal(evaluateCheck("length-lt", "5", "abc", variables), true);
    assert.equal(evaluateCheck("length-gt", "2", "abc", variables), true);
    assert.equal(evaluateCheck("regex", "^a.c$", "abc", variables), true);
    assert.equal(evaluateCheck("non-empty", undefined, "  ", variables), false);
    assert.equal(evaluateCheck("non-empty", undefined, "x", variables), true);
  });

  test("a custom block with a check action routes and loops like the standalone check", async () => {
    const script = scriptedComplete(["no", "no", "yes"]);
    const checkDef = { id: "gate", name: "Gate", action: { kind: "check" as const, operator: "equals" as const, value: "yes" } };
    const graph: PipelineGraph = {
      nodes: [node("s", "start"), node("m", "model", { modelId: model.id }), node("c", "custom", { customBlockId: "gate" }), node("o", "output")],
      edges: [
        { id: "e1", from: "s", to: "m", port: "out" },
        { id: "e2", from: "m", to: "c", port: "out" },
        { id: "e3", from: "c", to: "o", port: "pass" },
        { id: "e4", from: "c", to: "m", port: "fail" },
      ],
    };
    const events = await collect(graph, { complete: script.complete, maxCheckRetries: 4, customBlocks: [checkDef] });
    assert.equal(script.calls() >= 3, true);
    assert.equal(events.some((event) => event.type === "complete" && event.output === "yes"), true);
    assert.equal(events.some((event) => event.type === "error"), false);
  });

  test("a custom check's retries override the workspace default in both directions", async () => {
    const checkDef = (retries?: number) => ({
      id: "gate", name: "Gate",
      action: { kind: "check" as const, operator: "equals" as const, value: "yes", ...(retries === undefined ? {} : { retries }) },
    });
    const graph = (): PipelineGraph => ({
      nodes: [node("s", "start"), node("m", "model", { modelId: model.id }), node("c", "custom", { customBlockId: "gate" }), node("o", "output")],
      edges: [
        { id: "e1", from: "s", to: "m", port: "out" },
        { id: "e2", from: "m", to: "c", port: "out" },
        { id: "e3", from: "c", to: "o", port: "pass" },
        { id: "e4", from: "c", to: "m", port: "fail" },
      ],
    });
    // Workspace default 1, but the block allows 5: three "no" attempts then a pass.
    const raised = await collect(graph(), { complete: scriptedComplete(["no", "no", "yes"]).complete, maxCheckRetries: 1, customBlocks: [checkDef(5)] });
    assert.equal(lastComplete(raised), "yes");
    // Per-block budget 1 inside a generous workspace default: stops after two attempts.
    const lowered = await collect(graph(), { complete: scriptedComplete(["no"]).complete, maxCheckRetries: 5, customBlocks: [checkDef(1)] });
    assert.match(lastError(lowered), /failed on every retry/);
    assert.equal(lowered.filter((event) => event.type === "node-complete" && event.nodeId === "m").length, 2);
  });

  test("the standalone Check block's own retry field overrides the workspace default", async () => {
    const graph: PipelineGraph = {
      nodes: [node("s", "start"), node("m", "model", { modelId: model.id }), node("c", "check", { checkOperator: "equals", value: "yes", checkRetries: 1 }), node("o", "output")],
      edges: [
        { id: "e1", from: "s", to: "m", port: "out" },
        { id: "e2", from: "m", to: "c", port: "out" },
        { id: "e3", from: "c", to: "o", port: "pass" },
        { id: "e4", from: "c", to: "m", port: "fail" },
      ],
    };
    const events = await collect(graph, { complete: scriptedComplete(["no"]).complete, maxCheckRetries: 5 });
    assert.match(lastError(events), /failed on every retry/);
    // Budget 1 means fail attempt 1 loops, attempt 2 errors: exactly two executions.
    assert.equal(events.filter((event) => event.type === "node-complete" && event.nodeId === "m").length, 2);
  });

  test("custom check definitions validate branching configuration", async () => {
    const checkDef = (action: Record<string, unknown>) => ({
      id: "gate", name: "Gate", action: action as unknown as CustomBlockDefinition["action"],
    });
    const base: PipelineGraph = {
      nodes: [node("s", "start"), node("m", "model", { modelId: model.id }), node("c", "custom", { customBlockId: "gate" }), node("o", "output")],
      edges: [
        { id: "e1", from: "s", to: "m", port: "out" },
        { id: "e2", from: "m", to: "c", port: "out" },
        { id: "e3", from: "c", to: "o", port: "pass" },
        { id: "e4", from: "c", to: "m", port: "fail" },
      ],
    };
    assert.deepEqual(validateGraphIssues(base, [model], [checkDef({ kind: "check", operator: "non-empty" })]), []);
    // An out-port edge is invalid on a branching custom node.
    const wrongPort = { ...base, edges: base.edges.map((edge) => edge.from === "c" ? { ...edge, port: "out" as const } : edge) };
    assert.deepEqual(validateGraphIssues(wrongPort, [model], [checkDef({ kind: "check", operator: "non-empty" })]).map((issue) => issue.code), ["edge-port", "unfinished-path"]);
    // A malformed regex def is refused wholesale before the graph is even walked.
    assert.deepEqual(validateGraphIssues(base, [model], [checkDef({ kind: "check", operator: "regex", value: "([unclosed" })]),
      [{ code: "custom-config", message: "Custom block configuration is invalid." }]);
    // Invalid defs are refused at the request boundary before a run starts.
    const events: PipelineEvent[] = [];
    for await (const event of runPipeline({
      graph: base, models: [model], input: "seed", maxOutputTokens: 32,
      customBlocks: [checkDef({ kind: "check", operator: "wat" })], complete: async () => ({ text: "" }),
    })) events.push(event);
    const error = events.find((event) => event.type === "error");
    assert.ok(error);
    assert.match(error.error!, /custom block configuration/i);
  });

  test("retry defaults and caps", () => {
    assert.equal(DEFAULT_CHECK_RETRIES, 3);
    assert.ok(LIMITS.checkRetries >= DEFAULT_CHECK_RETRIES);
  });
}

function lastError(events: PipelineEvent[]): string {
  const error = events.find((event) => event.type === "error");
  assert.ok(error);
  return error.error!;
}

function lastComplete(events: PipelineEvent[]): string {
  const complete = events.find((event) => event.type === "complete");
  assert.ok(complete);
  return complete.output!;
}
