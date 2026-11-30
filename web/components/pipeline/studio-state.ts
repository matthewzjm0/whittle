import { defaultGraph, DEFAULT_CHECK_RETRIES, LIMITS, validateCustomBlocks } from "../../lib/pipeline";
import { validateGraphIssues, validateModels } from "../../lib/pipeline/validation";
import type { GraphValidationCode } from "../../lib/pipeline/validation";
import { clipArtifacts, ARTIFACT_LIMITS } from "./artifact-state";
import { restoreWebResearch, serializeWebResearch } from "./web-research-settings";
import type { WebResearchSetting } from "./web-research-settings";
import type { CustomBlockDefinition, Message, PipelineGraph, StudioModel, TokenUsage } from "../../lib/pipeline";

export type ChatMessage = Message & { id: string; createdAt: number; modelName?: string; usage?: TokenUsage };
export type Conversation = {
  id: string;
  title: string;
  modelId: string;
  pipelineId: string | null;
  system: string;
  historyLimit: number;
  messages: ChatMessage[];
  /** A background pipeline run whose reply has not arrived yet; the app reconnects to it after a reload. */
  pendingRun?: PendingRun;
};
export type PendingRun = { runId: string; startedAt: number; pipelineName: string };
/** Background-run behaviour for pipeline chats. Caps are enforced by the server, not just reported. */
export type RunSettings = {
  background: boolean;
  maxCostUsd?: number;
  maxModelCalls?: number;
  maxDurationMinutes?: number;
  /** HTTPS URL that receives a JSON summary when a background run finishes. */
  webhookUrl?: string;
  /** Show a browser notification when a background run finishes while this page is open in the background. */
  notifyBrowser: boolean;
};
export const RUN_SETTING_LIMITS = { maxCostUsd: 10_000, maxModelCalls: LIMITS.pipelineModelCalls, maxDurationMinutes: 7 * 24 * 60 } as const;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function defaultRunSettings(): RunSettings {
  return { background: true, notifyBrowser: false };
}

export function restoreRunSettings(value: unknown): RunSettings {
  const settings = defaultRunSettings();
  if (!value || typeof value !== "object" || Array.isArray(value)) return settings;
  const raw = value as Record<string, unknown>;
  if (typeof raw.background === "boolean") settings.background = raw.background;
  if (typeof raw.notifyBrowser === "boolean") settings.notifyBrowser = raw.notifyBrowser;
  const positive = (item: unknown, max: number, integer: boolean) => typeof item === "number" && Number.isFinite(item) && item > 0 && item <= max && (!integer || Number.isInteger(item));
  if (positive(raw.maxCostUsd, RUN_SETTING_LIMITS.maxCostUsd, false)) settings.maxCostUsd = raw.maxCostUsd as number;
  if (positive(raw.maxModelCalls, RUN_SETTING_LIMITS.maxModelCalls, true)) settings.maxModelCalls = raw.maxModelCalls as number;
  if (positive(raw.maxDurationMinutes, RUN_SETTING_LIMITS.maxDurationMinutes, true)) settings.maxDurationMinutes = raw.maxDurationMinutes as number;
  if (typeof raw.webhookUrl === "string" && raw.webhookUrl.length <= 2048 && /^https:\/\/\S+$/i.test(raw.webhookUrl)) settings.webhookUrl = raw.webhookUrl;
  return settings;
}

function restoreOpenPipelines(value: unknown, existing: Set<string>, active: string): string[] {
  const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && existing.has(id)) : [];
  const unique = [...new Set(ids)].slice(0, MAX_OPEN_PIPELINES);
  return unique.length ? unique : [active];
}

function restorePendingRun(value: unknown): PendingRun | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { runId, startedAt, pipelineName } = value as Record<string, unknown>;
  if (typeof runId !== "string" || !RUN_ID.test(runId) || typeof startedAt !== "number" || !Number.isFinite(startedAt)
    || typeof pipelineName !== "string" || pipelineName.length > 128) return undefined;
  return { runId, startedAt, pipelineName };
}
export type SavedPipeline = {
  id: string; name: string; graph: PipelineGraph; input: string; saved?: boolean; starred?: boolean;
  /** What the pipeline does, in a sentence or two. Agents use it to pick the right pipeline. */
  description?: string;
  /** A typical input, so people and agents know what to send. */
  exampleInput?: string;
};
export const PIPELINE_TEXT_LIMITS = { description: 500, exampleInput: 2000 } as const;
/** Most pipeline tabs kept open at once. */
export const MAX_OPEN_PIPELINES = 12;
export type CustomBlock = CustomBlockDefinition;
export type ArtifactKind = "html" | "text";
export type ArtifactVersion = { text: string; createdAt: number };
export type Artifact = {
  id: string;
  title: string;
  kind: ArtifactKind;
  /** Conversation the artifact was captured from; detached artifacts have none. */
  conversationId?: string;
  versions: ArtifactVersion[];
  updatedAt: number;
};
export type StudioState = {
  version: 3;
  models: StudioModel[];
  customBlocks: CustomBlock[];
  pipelines: SavedPipeline[];
  activePipelineId: string;
  // Active editor values mirror the selected saved pipeline for convenience.
  graph: PipelineGraph;
  pipelineName: string;
  input: string;
  outputTokensMode: "auto" | "manual";
  maxOutputTokens: number;
  responseMode: "minimal" | "detailed";
  /** Global Check fail-edge retry budget, sent with every pipeline run. */
  maxCheckRetries: number;
  /** Per-request provider timeout override (ms); defaults to LIMITS.providerTimeoutMs. */
  providerTimeoutMs: number;
  conversations: Conversation[];
  activeConversationId: string | null;
  artifacts: Artifact[];
  runSettings: RunSettings;
  /** Pipelines open as tabs in the editor, in tab order. */
  openPipelineIds: string[];
  /** Save pipeline edits automatically shortly after they are made. */
  autosavePipelines: boolean;
  /**
   * Search provider for the built-in web tools, sent with every pipeline run. Absent or
   * provider "none" means no provider. Its Brave key is memory-only and never saved.
   */
  webResearch?: WebResearchSetting;
};
export const STORAGE_KEY = "pipeline-studio.v1";

export function isPipelineSaved(pipeline: SavedPipeline | undefined): boolean {
  return pipeline?.saved === true;
}

function withoutApiKey<T extends { apiKey?: string }>(value: T): Omit<T, "apiKey"> {
  const safe = { ...value };
  delete safe.apiKey;
  return safe;
}

export function initialState(): StudioState {
  const graph = defaultGraph();
  return { version: 3, models: [], customBlocks: [], pipelines: [{ id: "pipeline-default", name: "Untitled pipeline", graph, input: "" }], activePipelineId: "pipeline-default", graph, pipelineName: "Untitled pipeline", input: "", outputTokensMode: "auto", maxOutputTokens: 2048, responseMode: "minimal", maxCheckRetries: DEFAULT_CHECK_RETRIES, providerTimeoutMs: LIMITS.providerTimeoutMs, conversations: [], activeConversationId: null, artifacts: [], runSettings: defaultRunSettings(), openPipelineIds: ["pipeline-default"], autosavePipelines: true };
}

export function newConversation(modelId = ""): Conversation {
  return { id: crypto.randomUUID(), title: "New conversation", modelId, pipelineId: null, system: "", historyLimit: 40, messages: [] };
}

export function newChatMessage(role: "user" | "assistant", content: string, modelName?: string, usage?: TokenUsage): ChatMessage {
  return { id: crypto.randomUUID(), role, content, createdAt: Date.now(), ...(modelName ? { modelName } : {}), ...(usage ? { usage } : {}) };
}

export function chatContext(conversation: Conversation, messages = conversation.messages): Message[] {
  return [
    ...(conversation.system.trim() ? [{ role: "system" as const, content: conversation.system }] : []),
    ...messages.slice(-conversation.historyLimit).map(({ role, content }) => ({ role, content })),
  ];
}

export function formatPipelineChatInput(messages: Message[]): string {
  return messages.filter((message) => message.role !== "system")
    .map((message) => `${message.role === "user" ? "User" : "Assistant"}:\n${message.content}`)
    .join("\n\n");
}

export function serializeState(state: StudioState, includeModelKeys = true): string {
  return JSON.stringify({
    ...state,
    version: 3,
    // Model API keys are stored locally by user request so runs survive a reload.
    // Custom block credentials stay memory-only.
    models: state.models.map(({ id, name, model, baseUrl, contextWindow, api, outputTokenField, inputCostPerMillion, outputCostPerMillion, apiKey }) => ({
      id, name, model, baseUrl, contextWindow,
      ...(api && api !== "openai" ? { api } : {}),
      ...(outputTokenField ? { outputTokenField } : {}),
      ...(inputCostPerMillion !== undefined ? { inputCostPerMillion } : {}),
      ...(outputCostPerMillion !== undefined ? { outputCostPerMillion } : {}),
      ...(includeModelKeys && apiKey ? { apiKey } : {}),
    })),
    customBlocks: state.customBlocks.map(withoutApiKey),
    ...(state.webResearch ? { webResearch: serializeWebResearch(state.webResearch) } : {}),
    artifacts: clipArtifacts(state.artifacts),
  });
}

/** Validation codes that a saved draft may still have; runs re-check them before executing. */
const DRAFT_ERRORS = new Set<GraphValidationCode>([
  "start-count", "unfinished-path", "model-missing", "agent-missing", "leader-missing", "leader-pool",
  "worker-missing", "worker-pool", "worker-limit", "condition-incomplete", "variable-incomplete", "check-incomplete",
  "custom-config", "orchestrator-wiring", "worker-wiring", "model-tools",
]);

/** Shape and reference check for a stored pipeline graph. Drafts may be incomplete but never malformed. */
export function isValidSavedGraph(graph: PipelineGraph, models: StudioModel[], customBlocks: CustomBlockDefinition[]): boolean {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || graph.nodes.length > 64 || graph.edges.length > 128
  || !graph.nodes.every((n) => n && typeof n.id === "string" && ["start", "model", "agent", "delegated", "condition", "check", "variable", "output", "custom"].includes(n.type)
    && typeof n.label === "string" && Number.isFinite(n.x) && Number.isFinite(n.y) && Math.abs(n.x) <= 100_000 && Math.abs(n.y) <= 100_000
     && [n.prompt, n.value, n.modelId, n.validatorModelId, n.variable, n.customBlockId, n.checkOperator].every((value) => value === undefined || typeof value === "string")
    && (n.workerModelIds === undefined || Array.isArray(n.workerModelIds) && n.workerModelIds.every((value) => typeof value === "string"))
    && (n.leaderPool === undefined || Array.isArray(n.leaderPool) && n.leaderPool.every((value) => typeof value === "string"))
    && (n.workerPool === undefined || Array.isArray(n.workerPool) && n.workerPool.every((value) => typeof value === "string"))
    && (n.outputVariables === undefined || Array.isArray(n.outputVariables) && n.outputVariables.every((value) => typeof value === "string"))
    && (n.readVariables === undefined || Array.isArray(n.readVariables) && n.readVariables.every((value) => typeof value === "string"))
    && (n.checkRetries === undefined || typeof n.checkRetries === "number")
    && (n.leaderAuto === undefined || ["cheap", "value", "performance"].includes(n.leaderAuto))
    && (n.workerAuto === undefined || ["cheap", "value", "performance"].includes(n.workerAuto))
    && (n.maxWorkers === undefined || typeof n.maxWorkers === "number")
    && (n.maxSteps === undefined || typeof n.maxSteps === "number")
    && (n.tools === undefined || (typeof n.tools === "object" && n.tools !== null && !Array.isArray(n.tools)))
    && (n.condition === undefined || ["contains", "not-contains", "equals"].includes(n.condition)))
  || !graph.edges.every((e) => e && typeof e.id === "string" && typeof e.from === "string" && typeof e.to === "string" && ["out", "pass", "fail"].includes(e.port))) return false;
  return !((!graph.nodes.length && graph.edges.length) || (graph.nodes.length && validateGraphIssues(graph, models, customBlocks).some((issue) => !DRAFT_ERRORS.has(issue.code))));
}

export function restoreState(raw: string): StudioState {
  const parsed = JSON.parse(raw) as Omit<StudioState, "version" | "customBlocks"> & { version: number; customBlocks?: unknown };
  if (![1, 2, 3].includes(parsed.version) || !Array.isArray(parsed.models) || !Array.isArray(parsed.conversations)) throw new Error("Unsupported saved workspace.");
  // Model API keys may be stored locally by user choice; custom block credentials are still never restored.
  const models = parsed.models.map((rawModel) => {
    if (!rawModel || typeof rawModel !== "object") throw new Error("Invalid saved models.");
    const { id, name, model, baseUrl, contextWindow, api, outputTokenField, inputCostPerMillion, outputCostPerMillion } = rawModel;
    return {
      id, name, model, baseUrl, contextWindow,
      ...(api === "anthropic" || api === "gemini" ? { api } : {}),
      ...(outputTokenField ? { outputTokenField } : {}),
      ...(typeof inputCostPerMillion === "number" ? { inputCostPerMillion } : {}),
      ...(typeof outputCostPerMillion === "number" ? { outputCostPerMillion } : {}),
      ...(typeof rawModel.apiKey === "string" && rawModel.apiKey.length <= 4096 && /^[\x21-\x7e]*$/.test(rawModel.apiKey) ? { apiKey: rawModel.apiKey } : {}),
    };
  });
  validateModels(models);
  const rawCustomBlocks = parsed.customBlocks ?? [];
  if (!Array.isArray(rawCustomBlocks) || rawCustomBlocks.length > 64) throw new Error("Invalid custom blocks.");
  const customBlocks = rawCustomBlocks.map((rawBlock) => {
    if (!rawBlock || typeof rawBlock !== "object" || Array.isArray(rawBlock)) throw new Error("Invalid custom blocks.");
    const block = { ...(rawBlock as Record<string, unknown>) };
    delete block.apiKey;
    if (block.action && typeof block.action === "object" && !Array.isArray(block.action)) return block as unknown as CustomBlockDefinition;
    if (typeof block.modelId === "string" && typeof block.prompt === "string") {
      return { id: block.id, name: block.name, action: { kind: "model", modelId: block.modelId, prompt: block.prompt } } as CustomBlockDefinition;
    }
    throw new Error("Invalid custom blocks.");
  });
  validateCustomBlocks(customBlocks);
  const referencedModelIds = customBlocks.flatMap((block) => block.action.kind === "model" ? [block.action.modelId] : []);
  if (referencedModelIds.some((modelId) => !models.some((model) => model.id === modelId))) throw new Error("Invalid custom blocks.");
  const validGraph = (graph: PipelineGraph) => isValidSavedGraph(graph, models, customBlocks);
  const pipelines = parsed.version === 1
    ? [{ id: "pipeline-migrated", name: parsed.pipelineName || "Untitled pipeline", graph: parsed.graph, input: parsed.input || "" }]
    : parsed.pipelines;
  if (!Array.isArray(pipelines) || pipelines.length < 1 || pipelines.length > 100
    || !pipelines.every((pipeline) => pipeline && typeof pipeline.id === "string" && pipeline.id.length > 0 && pipeline.id.length <= 128
      && typeof pipeline.name === "string" && pipeline.name.length <= 100 && typeof pipeline.input === "string" && pipeline.input.length <= LIMITS.inputChars
      && (pipeline.saved === undefined || typeof pipeline.saved === "boolean")
      && (pipeline.starred === undefined || typeof pipeline.starred === "boolean")
      && (pipeline.description === undefined || (typeof pipeline.description === "string" && pipeline.description.length <= PIPELINE_TEXT_LIMITS.description))
      && (pipeline.exampleInput === undefined || (typeof pipeline.exampleInput === "string" && pipeline.exampleInput.length <= PIPELINE_TEXT_LIMITS.exampleInput))
      && validGraph(pipeline.graph))
    || new Set(pipelines.map((pipeline) => pipeline.id)).size !== pipelines.length) throw new Error("Invalid saved pipelines.");
  const activePipelineId = pipelines.some((pipeline) => pipeline.id === parsed.activePipelineId)
    ? parsed.activePipelineId : pipelines[0].id;
  const activePipeline = pipelines.find((pipeline) => pipeline.id === activePipelineId)!;
  const pipelineIds = new Set(pipelines.map((pipeline) => pipeline.id));
  const conversations = parsed.conversations.filter((c) => c && typeof c.id === "string" && typeof c.title === "string"
    && typeof c.modelId === "string" && (c.pipelineId === undefined || c.pipelineId === null || (typeof c.pipelineId === "string" && pipelineIds.has(c.pipelineId)))
    && typeof c.system === "string" && c.system.length <= LIMITS.templateChars
    && Number.isInteger(c.historyLimit) && c.historyLimit > 0 && c.historyLimit <= 200
    && Array.isArray(c.messages) && c.messages.every((m) => m && typeof m.id === "string" && typeof m.content === "string" && m.content.length <= LIMITS.textChars
      && ["user", "assistant"].includes(m.role) && typeof m.createdAt === "number" && Number.isFinite(m.createdAt)
      && (m.modelName === undefined || typeof m.modelName === "string")
      && (m.usage === undefined || (m.usage && Number.isSafeInteger(m.usage.input) && m.usage.input >= 0 && Number.isSafeInteger(m.usage.output) && m.usage.output >= 0)))).slice(0, 100);
  if (conversations.length !== parsed.conversations.length) throw new Error("Invalid saved conversations.");
  for (const conversation of conversations) {
    const pendingRun = restorePendingRun(conversation.pendingRun);
    if (pendingRun) conversation.pendingRun = pendingRun;
    else delete conversation.pendingRun;
  }
  const rawArtifacts = parsed.artifacts ?? [];
  if (!Array.isArray(rawArtifacts)) throw new Error("Invalid saved artifacts.");
  const artifacts = clipArtifacts(rawArtifacts.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid saved artifacts.");
    const { id, title, kind, conversationId, versions, updatedAt } = raw;
    if (typeof id !== "string" || !id || id.length > 128 || typeof title !== "string" || !title.trim() || title.length > 200
      || (kind !== "html" && kind !== "text") || !Array.isArray(versions) || !versions.length
      || versions.length > ARTIFACT_LIMITS.versionsPerArtifact || typeof updatedAt !== "number" || !Number.isFinite(updatedAt)
      || versions.some((version) => !version || typeof version !== "object" || typeof version.text !== "string"
        || version.text.length > ARTIFACT_LIMITS.versionChars || typeof version.createdAt !== "number" || !Number.isFinite(version.createdAt))
      || (conversationId !== undefined && (typeof conversationId !== "string" || !conversationId || conversationId.length > 128)))
      throw new Error("Invalid saved artifacts.");
    return {
      id, title, kind, updatedAt,
      ...(conversationId === undefined ? {} : { conversationId }),
      versions: (versions as Array<{ text: string; createdAt: number }>).map((version) => ({ text: version.text, createdAt: version.createdAt })),
    } as Artifact;
  }));
  return {
    version: 3, models, customBlocks, pipelines, activePipelineId, graph: activePipeline.graph, conversations,
    pipelineName: activePipeline.name,
    input: activePipeline.input,
    outputTokensMode: parsed.outputTokensMode === "manual" ? "manual" : "auto",
    maxOutputTokens: Number.isInteger(parsed.maxOutputTokens) && parsed.maxOutputTokens > 0 && parsed.maxOutputTokens <= 32768 ? parsed.maxOutputTokens : 2048,
    responseMode: parsed.responseMode === "detailed" ? "detailed" : "minimal",
    maxCheckRetries: Number.isInteger(parsed.maxCheckRetries) && parsed.maxCheckRetries >= 1 && parsed.maxCheckRetries <= LIMITS.checkRetries
      ? parsed.maxCheckRetries : DEFAULT_CHECK_RETRIES,
    providerTimeoutMs: Number.isInteger(parsed.providerTimeoutMs) && parsed.providerTimeoutMs >= 10_000 && parsed.providerTimeoutMs <= LIMITS.providerTimeoutMaxMs
      ? parsed.providerTimeoutMs : LIMITS.providerTimeoutMs,
    activeConversationId: conversations.some((c) => c.id === parsed.activeConversationId) ? parsed.activeConversationId : conversations[0]?.id ?? null,
    artifacts,
    runSettings: restoreRunSettings((parsed as { runSettings?: unknown }).runSettings),
    openPipelineIds: restoreOpenPipelines((parsed as { openPipelineIds?: unknown }).openPipelineIds, pipelineIds, activePipelineId),
    autosavePipelines: (parsed as { autosavePipelines?: unknown }).autosavePipelines !== false,
    ...restoredWebResearch((parsed as { webResearch?: unknown }).webResearch),
  };
}

/** Saved web research setting; omitted (no provider) by default. The Brave key is never restored. */
function restoredWebResearch(value: unknown): { webResearch?: WebResearchSetting } {
  const setting = restoreWebResearch(value);
  return setting.provider === "none" ? {} : { webResearch: setting };
}
