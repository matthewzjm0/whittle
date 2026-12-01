import type { CheckOperator } from "./check";

/** Wire format a model endpoint speaks. Absent means "openai" (OpenAI-compatible chat completions). */
export type ModelApi = "openai" | "anthropic" | "gemini";

export interface StudioModel {
  id: string;
  name: string;
  model: string;
  baseUrl: string;
  contextWindow: number;
  apiKey?: string;
  api?: ModelApi;
  outputTokenField?: "max_tokens" | "max_completion_tokens";
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
}

export type DelegationAuto = "cheap" | "value" | "performance";
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelConnection {
  baseUrl: string;
  apiKey?: string;
  api?: ModelApi;
}

export interface ModelChoice {
  id: string;
  name: string;
  contextWindow?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON text exactly as the model produced it; parse and validate before use. */
  arguments: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema object describing the tool's arguments. */
  parameters: object;
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Only on assistant messages that requested tools. */
  toolCalls?: ToolCall[];
  /** Only on tool messages: the id of the call being answered. */
  toolCallId?: string;
}

/** Check-block test operators; values live in ./check. */
export type { CheckOperator } from "./check";

export interface PipelineNode {
  id: string;
  type: "start" | "model" | "agent" | "delegated" | "custom" | "condition" | "check" | "variable" | "output";
  x: number;
  y: number;
  label: string;
  modelId?: string;
  /** Model block role; omitted in older workspaces means a normal single model call. */
  modelMode?: "single" | "orchestrator" | "worker" | "assembler";
  effort?: ReasoningEffort;
  workerModelIds?: string[];
  leaderAuto?: DelegationAuto;
  leaderPool?: string[];
  workerAuto?: DelegationAuto;
  workerPool?: string[];
  validatorModelId?: string;
  maxWorkers?: number;
  customBlockId?: string;
  prompt?: string;
  condition?: "contains" | "not-contains" | "equals";
  /** Check blocks only: deterministic test applied to the previous block's output. */
  checkOperator?: CheckOperator;
  /** Check blocks only; optional per-block retry budget for the fail edge, overriding the workspace default. */
  checkRetries?: number;
  value?: string;
  variable?: string;
  /**
   * Model, Agent, Delegated and Custom blocks only: after the block completes, its output is
   * stored in each listed variable for later steps to read with {{name}}.
   */
  outputVariables?: string[];
  /** Same block types as outputVariables: reference list of variable names the prompt reads. */
  readVariables?: string[];
  /** Model and Agent blocks: maximum number of model calls inside the block's tool loop. */
  maxSteps?: number;
  /**
   * Single Model blocks (and Agent blocks, which always have files): built-in tools. Web is on by
   * default when the run has a search provider, unless set to false; files are opt-in.
   */
  tools?: { web?: boolean; files?: boolean };
}

export interface PipelineEdge {
  id: string;
  from: string;
  to: string;
  port: "out" | "pass" | "fail";
  /** Visual-only control-point offset so crossing wires can be routed by hand. Ignored by the runner. */
  curve?: { x: number; y: number };
}

export interface PipelineGraph {
  nodes: PipelineNode[];
  edges: PipelineEdge[];
}

export interface TokenUsage {
  input: number;
  output: number;
  cost?: number;
}

export type CustomAction =
  | { kind: "model"; modelId: string; prompt: string }
  | { kind: "template"; template: string }
  | { kind: "math"; operation: "add" | "subtract" | "multiply" | "divide"; operand: number }
  | { kind: "check"; operator: CheckOperator; value?: string; retries?: number }
  | {
      kind: "http";
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      url: string;
      bodyTemplate?: string;
      responsePath?: string;
      authHeader?: string;
      authPrefix?: string;
      headers?: Record<string, string>;
    }
  | { kind: "cost" }
  /** GET one web page through the guarded transport; urlTemplate defaults to the incoming value. */
  | { kind: "fetch"; urlTemplate?: string; maxChars?: number }
  /** Web search; baseUrl is required for SearXNG and absent for Brave (which uses the block's apiKey). */
  | { kind: "search"; provider: "searxng" | "brave"; queryTemplate?: string; count?: number; baseUrl?: string };

export interface CustomBlockDefinition {
  id: string;
  name: string;
  action: CustomAction;
  apiKey?: string;
}

export interface CustomHttpRequest {
  definition: CustomBlockDefinition;
  input: string;
  value: string;
  variables: ReadonlyMap<string, string>;
  signal: AbortSignal;
  /** The URL was chosen by a model (fetch_page tool): loopback is never allowed, even with PIPELINE_ALLOW_LOOPBACK. */
  untrustedUrl?: boolean;
}

export type CustomHttp = (request: CustomHttpRequest) => Promise<string>;

export type PipelineEvent = {
  type: "node-start" | "node-complete" | "complete" | "error" | "node-iteration" | "worker-input";
  nodeId?: string;
  branchId?: string;
  output?: string;
  error?: string;
  usage?: TokenUsage;
  /** Agent blocks only, for type "node-iteration": this event's 1-based model call within the block. */
  iteration?: number;
  /** Agent blocks only, for type "node-iteration": the tool name when a tool result is reported. */
  tool?: string;
  /** Worker input events only: exact messages sent to the worker model, without credentials. */
  messages?: Message[];
  /** Worker input events only: the orchestrator's assignment to this worker. */
  assignment?: string;
};

export interface CompletionResult {
  text: string;
  toolCalls?: ToolCall[];
  usage?: TokenUsage;
}

export type Complete = (
  model: StudioModel,
  messages: Message[],
  maxOutputTokens: number,
  signal: AbortSignal,
  effort?: ReasoningEffort,
  tools?: ToolSpec[],
) => Promise<CompletionResult>;

/**
 * Server-side tool set offered to agent blocks. Workspace tools satisfy this structurally,
 * but the runner never imports the filesystem implementation: index.ts stays browser-safe.
 */
export interface AgentTools {
  specs: ToolSpec[];
  /** Executes one tool call. Failures are returned to the model as "Error: ..." text; only cancellation throws. */
  execute(call: ToolCall, signal: AbortSignal): Promise<string>;
}

export type PipelineRequest =
  | { mode: "models"; connection: ModelConnection }
  | { mode: "chat"; model: StudioModel; messages: Message[]; maxOutputTokens: number; timeoutMs?: number }
  | {
      mode: "pipeline";
      graph: PipelineGraph;
      models: StudioModel[];
      input: string;
      maxOutputTokens: number;
      customBlocks?: CustomBlockDefinition[];
      /** Retries allowed for each reachable Check block's fail edge before the run errors. */
      maxCheckRetries?: number;
      /** Optional per-request provider timeout override, clamped by LIMITS.providerTimeoutMaxMs. */
      timeoutMs?: number;
      /** Optional per-run caps (see budget.ts), enforced on the server for streamed runs too. */
      budget?: { maxCostUsd?: number; maxModelCalls?: number; maxDurationMs?: number };
      /** Search provider for the built-in web tools; the Brave key is memory-only. */
      webResearch?: { provider: "searxng" | "brave"; baseUrl?: string; apiKey?: string };
    };
