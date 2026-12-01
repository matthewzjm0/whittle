import { hasBrand, markBrand } from "./brand";

export const LIMITS = {
  nodes: 64,
  edges: 128,
  /** Largest absolute wire handle offset in canvas pixels. */
  curveOffset: 4000,
  executionBranches: 128,
  executionSteps: 512,
  pipelineModelCalls: 256,
  models: 32,
  delegatedWorkers: 32,
  delegatedRoleChars: 128,
  delegatedTaskChars: 2048,
  customBlocks: 64,
  customHeaders: 8,
  customHeaderValueChars: 1024,
  modelChoices: 1000,
  /** Pages followed during model discovery (the total is still capped by modelChoices). */
  modelDiscoveryPages: 10,
  messages: 256,
  inputChars: 524_288,
  textChars: 1_048_576,
  templateChars: 32_768,
  stateChars: 2_097_152,
  requestBytes: 8_388_608,
  providerBytes: 2_097_152,
  minContextTokens: 256,
  contextTokens: 2_000_000,
  outputTokens: 32_768,
  providerTimeoutMs: 120_000,
  providerTimeoutMaxMs: 600_000,
  modelCostPerMillion: 1_000_000,
  tools: 16,
  toolNameChars: 64,
  toolDescriptionChars: 1024,
  toolSchemaChars: 8192,
  toolCallsPerReply: 16,
  toolCallIdChars: 128,
  toolArgumentChars: 65_536,
  agentMaxSteps: 64,
  /** Tool calls one block may execute in total (web requests, file operations, commands); later calls get an error. */
  agentToolCalls: 128,
  checkRetries: 20,
  checkTargetChars: 2048,
  variablesPerNode: 8,
} as const;

export const DEFAULT_DELEGATED_WORKERS = 8;
export const DEFAULT_AGENT_STEPS = 24;
export const DEFAULT_CHECK_RETRIES = 3;

const errors = {
  request: [400, "Invalid or oversized request."],
  graph: [400, "Pipeline graph is invalid."],
  fanout: [400, "Pipeline branching exceeded the per-run execution or model-call limit."],
  models: [400, "Model configuration is invalid."],
  custom: [400, "Custom block configuration is invalid."],
  customBody: [400, "The HTTP block's body template did not produce valid JSON. Put placeholders inside quotes, for example {\"query\":\"{{value}}\"}."],
  context: [400, "Estimated input plus reserved output exceeds the model context window."],
  template: [400, "Template contains an unknown variable or malformed placeholder."],
  state: [400, "Pipeline text or variable state exceeds the size limit."],
  endpoint: [400, "Endpoint must use HTTPS or explicit HTTP loopback without embedded credentials or fragments; model endpoints cannot include a query."],
  address: [400, "Endpoint resolves to a blocked or unsafe address."],
  loopback: [403, "Loopback endpoints are disabled. Enable PIPELINE_ALLOW_LOOPBACK only on a trusted local server."],
  dns: [502, "Unable to resolve the model endpoint."],
  provider: [502, "Model request failed."],
  response: [502, "Model endpoint returned an invalid or oversized completion."],
  customProvider: [502, "Custom API request failed."],
  customResponse: [502, "Custom API returned an invalid or oversized response."],
  customDns: [502, "Unable to resolve the custom API endpoint."],
  customTimeout: [504, "Custom API request timed out."],
  fetchUrl: [400, "Fetch page needs an https:// URL in its input or URL template."],
  fetchType: [502, "Fetched page is not HTML, plain text or JSON."],
  fetchRedirect: [502, "Fetched page redirected too many times or to a blocked location."],
  webProvider: [502, "The web page or search service returned an error."],
  webResponse: [502, "The search service returned an invalid or oversized response."],
  searchQuery: [400, "Web search needs a non-empty query."],
  searchKey: [400, "Brave Search needs an API key on the block (re-enter it after reloading, or set WHITTLE_BLOCK_KEY_<ID> for the CLI)."],
  math: [400, "Arithmetic action requires a finite number and a non-zero divisor."],
  check: [400, "A Check block failed on every retry. Adjust the check, its retry limit, or the wiring it loops over."],
  join: [400, "A joined block never received all of its branch inputs; every incoming branch must be able to run."],
  delegation: [502, "The coordinator returned an invalid worker plan after one retry."],
  workerPlan: [502, "The orchestrator returned an invalid plan. Each connected worker must receive exactly one task."],
  legacyTeam: [400, "Legacy Team blocks cannot run. Convert them to Orchestrator mode and connect Worker blocks."],
  agent: [502, "The agent did not produce a final answer within its step budget."],
  agentProvider: [502, "Agent tools are not available on this server."],
  timeout: [504, "Model request timed out."],
  cancelled: [499, "Request cancelled."],
  webResearchKey: [400, "Web research with Brave Search needs an API key (re-enter it in Settings after reloading, or set WHITTLE_BRAVE_KEY on the server)."],
  webResearch: [400, "The web research setting is invalid: choose SearXNG with an address, or Brave Search."],
  budgetCost: [402, "Run stopped: it reached its cost limit."],
  budgetUnknownCost: [402, "Run stopped: a cost limit is set but this model reports no cost and has no per-token prices configured."],
  budgetCalls: [429, "Run stopped: it reached its model-call limit."],
  budgetTime: [408, "Run stopped: it reached its time limit."],
  runBusy: [429, "Too many background runs are already in progress. Wait for one to finish or stop one."],
  runActive: [409, "Stop this run before deleting it."],
  runMissing: [404, "That run was not found. It may have been deleted or pruned from history."],
  checkpoint: [400, "The saved run checkpoint is invalid or too large. Start the run again."],
  runNotResumable: [409, "This run cannot be resumed. Only interrupted runs with a saved checkpoint can continue; start it again instead."],
  runMismatch: [409, "The pipeline, models, input or settings changed since this run started, so it cannot be resumed. Start it again instead."],
  origin: [403, "A same-origin POST request is required."],
  media: [415, "Content-Type must be application/json."],
} as const;

const PIPELINE_ERROR = Symbol.for("whittle.PipelineError");

export class PipelineError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasBrand(value, PIPELINE_ERROR); }
  readonly status: number;
  readonly detail?: string;

  constructor(readonly code: keyof typeof errors, detail?: string) {
    // Details are sanitized: hostnames, bare HTTP codes, or an HTTP code plus up to two fixed
    // allowlisted reason slugs (see provider.ts). Provider response bodies are never echoed.
    const safe = detail && /^(?:[a-z0-9.-]{1,253}|HTTP \d{3}(?: [a-z0-9-]{1,40}){0,2})$/i.test(detail) ? detail : undefined;
    super(safe ? `${errors[code][1].replace(/\.$/, "")} (${safe}).` : errors[code][1]);
    this.name = "PipelineError";
    markBrand(this, PIPELINE_ERROR);
    this.status = errors[code][0];
    this.detail = safe;
  }
}

export function safeError(error: unknown): PipelineError {
  // Reconstruct from a closed set; never expose adapter errors or upstream bodies.
  if (error instanceof PipelineError && Object.prototype.hasOwnProperty.call(errors, error.code)) {
    return new PipelineError(error.code, error.detail);
  }
  return new PipelineError("provider");
}

export function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new PipelineError("cancelled");
}
