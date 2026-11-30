// Offline tests for the native Anthropic Messages and Google Gemini adapters. Every request goes to a
// loopback fixture; no real provider is contacted and no real key is used.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { createComplete, discoverModels } from "../lib/pipeline/provider";
import { geminiSchema } from "../lib/pipeline/provider-native";
import { handlePipelineRequest } from "../lib/pipeline/http";
import { validateModelConnection, validateModels } from "../lib/pipeline/validation";
import type { Message, ModelConnection, PipelineGraph, StudioModel, ToolSpec } from "../lib/pipeline/types";
import { initialState, restoreState, serializeState } from "../components/pipeline/studio-state";
import { createPipelineFile, importPipelineFile, parsePipelineFile } from "../components/pipeline/pipeline-file";
import { genericKeysAllowed, modelKeyVars, resolveModelKey } from "../cli/keys";

type Test = (name: string, run: () => void | Promise<void>) => void;
type Captured = { method?: string; url?: string; headers: IncomingHttpHeaders; body: unknown };
type Reply = { status?: number; headers?: Record<string, string>; body: unknown };

const KEY = "synthetic-native-key";
const signal = new AbortController().signal;

/** Starts a loopback fixture that records each request and answers with the queued replies, in order. */
async function withFixture(replies: Reply[], run: (base: string, captured: Captured[]) => Promise<void>): Promise<void> {
  const captured: Captured[] = [];
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    captured.push({
      method: incoming.method, url: incoming.url, headers: incoming.headers,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined,
    });
    const reply = replies.shift() ?? { status: 500, body: "no reply queued" };
    outgoing.writeHead(reply.status ?? 200, { "Content-Type": "application/json", ...reply.headers });
    outgoing.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try { await run(`http://127.0.0.1:${port}`, captured); }
  finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

const nativeModel = (api: "anthropic" | "gemini", baseUrl: string): StudioModel => ({
  id: `m-${api}`, name: api, model: api === "anthropic" ? "fixture-claude" : "fixture-gemini", baseUrl, contextWindow: 32_768, apiKey: KEY, api,
});

const lookupTool: ToolSpec = {
  name: "lookup", description: "Look up a term.",
  parameters: { type: "object", properties: { term: { type: "string" } }, required: ["term"], additionalProperties: false },
};

/** A conversation that already contains one tool round trip with two parallel calls. */
const toolConversation: Message[] = [
  { role: "system", content: "Be brief." },
  { role: "system", content: "Use tools." },
  { role: "user", content: "Define two words." },
  { role: "assistant", content: "Looking up.", toolCalls: [
    { id: "call_a", name: "lookup", arguments: "{\"term\":\"alpha\"}" },
    { id: "call_b", name: "lookup", arguments: "not json" },
  ] },
  { role: "tool", toolCallId: "call_a", content: "first letter" },
  { role: "tool", toolCallId: "call_b", content: "" },
  { role: "user", content: "Now summarize." },
];

function noKeyIn(record: Captured): void {
  assert.equal(record.url?.includes(KEY), false, "key must never appear in the URL");
  assert.equal(record.url?.includes("key="), false, "no key query parameter");
  assert.equal(JSON.stringify(record.body ?? null).includes(KEY), false, "key must never appear in the body");
}

const sameOrigin = (body: unknown) => new Request("http://localhost:3000/api/pipeline", {
  method: "POST", headers: { Origin: "http://localhost:3000", "Content-Type": "application/json" }, body: JSON.stringify(body),
});

export function registerNativeProviderTests(test: Test): void {
  test("Anthropic adapter shapes a Messages request: system, merged tool results, tools, headers only", async () => {
    await withFixture([{ body: { content: [{ type: "text", text: "summary" }], stop_reason: "end_turn", usage: { input_tokens: 30, output_tokens: 4 } } }], async (base, captured) => {
      const result = await createComplete({ allowLoopback: true })(nativeModel("anthropic", base), toolConversation, 128, signal, "high", [lookupTool]);
      assert.deepEqual(result, { text: "summary", usage: { input: 30, output: 4 } });
      const [record] = captured;
      assert.equal(record.method, "POST");
      assert.equal(record.url, "/v1/messages");
      assert.equal(record.headers["x-api-key"], KEY);
      assert.equal(record.headers["anthropic-version"], "2023-06-01");
      assert.equal(record.headers.authorization, undefined);
      noKeyIn(record);
      // Reasoning effort is not mapped for this API, so "high" adds nothing to the body.
      assert.deepEqual(record.body, {
        model: "fixture-claude", max_tokens: 128, system: "Be brief.\n\nUse tools.",
        messages: [
          { role: "user", content: [{ type: "text", text: "Define two words." }] },
          { role: "assistant", content: [
            { type: "text", text: "Looking up." },
            { type: "tool_use", id: "call_a", name: "lookup", input: { term: "alpha" } },
            { type: "tool_use", id: "call_b", name: "lookup", input: {} },
          ] },
          { role: "user", content: [
            { type: "tool_result", tool_use_id: "call_a", content: "first letter" },
            { type: "tool_result", tool_use_id: "call_b" },
            { type: "text", text: "Now summarize." },
          ] },
        ],
        tools: [{ name: "lookup", description: "Look up a term.", input_schema: lookupTool.parameters }],
        tool_choice: { type: "auto" },
      });
    });
  });

  test("Anthropic tool_use replies parse into tool calls and round-trip into the next request", async () => {
    await withFixture([
      { body: { content: [
        { type: "text", text: "Let me check." },
        { type: "tool_use", id: "toolu_fixture1", name: "lookup", input: { term: "beta" } },
      ], stop_reason: "tool_use", usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 } } },
      { body: { content: [{ type: "text", text: "Beta is the second letter." }], stop_reason: "end_turn" } },
    ], async (base, captured) => {
      const adapter = createComplete({ allowLoopback: true });
      const selected = { ...nativeModel("anthropic", `${base}/v1`) };
      const first = await adapter(selected, [{ role: "user", content: "What is beta?" }], 64, signal, undefined, [lookupTool]);
      assert.deepEqual(first, {
        text: "Let me check.", toolCalls: [{ id: "toolu_fixture1", name: "lookup", arguments: "{\"term\":\"beta\"}" }],
        usage: { input: 15, output: 7 },
      });
      assert.equal(captured[0].url, "/v1/messages", "a base ending in /v1 is not doubled");
      const followUp: Message[] = [
        { role: "user", content: "What is beta?" },
        { role: "assistant", content: first.text, toolCalls: first.toolCalls },
        { role: "tool", toolCallId: "toolu_fixture1", content: "second letter" },
      ];
      const second = await adapter(selected, followUp, 64, signal, undefined, [lookupTool]);
      assert.equal(second.text, "Beta is the second letter.");
      assert.equal(second.usage, undefined);
      const turns = (captured[1].body as { messages: unknown[] }).messages;
      assert.deepEqual(turns.slice(1), [
        { role: "assistant", content: [{ type: "text", text: "Let me check." }, { type: "tool_use", id: "toolu_fixture1", name: "lookup", input: { term: "beta" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fixture1", content: "second letter" }] },
      ]);
    });
  });

  test("Anthropic tool_use blocks are ignored when no tools were offered, and stop reasons are classified", async () => {
    await withFixture([
      { body: { content: [{ type: "text", text: "plain" }, { type: "tool_use", id: "toolu_x", name: "lookup", input: {} }] } },
      { body: { content: [{ type: "text", text: "cut" }], stop_reason: "max_tokens" } },
      { body: { content: [], stop_reason: "refusal" } },
      { body: { content: [] } },
      { body: { type: "message" } },
    ], async (base) => {
      const adapter = createComplete({ allowLoopback: true });
      const selected = nativeModel("anthropic", base);
      const prompt: Message[] = [{ role: "user", content: "hi" }];
      assert.deepEqual(await adapter(selected, prompt, 64, signal), { text: "plain" });
      for (const reason of ["incomplete-completion", "blocked-refusal", "missing-text", "missing-text"]) {
        await assert.rejects(adapter(selected, prompt, 64, signal), { message: `Model endpoint returned an invalid or oversized completion (${reason}).` });
      }
    });
  });

  test("Gemini adapter shapes generateContent: roles, systemInstruction, function parts, key in header only", async () => {
    await withFixture([{ body: { candidates: [{ content: { role: "model", parts: [{ text: "summary" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 21, candidatesTokenCount: 3, thoughtsTokenCount: 2 } } }], async (base, captured) => {
      const result = await createComplete({ allowLoopback: true })(nativeModel("gemini", base), toolConversation, 256, signal, "low", [lookupTool]);
      assert.deepEqual(result, { text: "summary", usage: { input: 21, output: 5 } });
      const [record] = captured;
      assert.equal(record.url, "/v1beta/models/fixture-gemini:generateContent");
      assert.equal(record.headers["x-goog-api-key"], KEY);
      assert.equal(record.headers.authorization, undefined);
      noKeyIn(record);
      assert.deepEqual(record.body, {
        contents: [
          { role: "user", parts: [{ text: "Define two words." }] },
          { role: "model", parts: [
            { text: "Looking up." },
            { functionCall: { name: "lookup", args: { term: "alpha" } } },
            { functionCall: { name: "lookup", args: {} } },
          ] },
          { role: "user", parts: [
            { functionResponse: { name: "lookup", response: { content: "first letter" } } },
            { functionResponse: { name: "lookup", response: { content: "" } } },
            { text: "Now summarize." },
          ] },
        ],
        systemInstruction: { parts: [{ text: "Be brief.\n\nUse tools." }] },
        generationConfig: { maxOutputTokens: 256 },
        tools: [{ functionDeclarations: [{ name: "lookup", description: "Look up a term.",
          parameters: { type: "object", properties: { term: { type: "string" } }, required: ["term"] } }] }],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
      });
    });
  });

  test("Gemini function calls get stable synthesized ids and thought signatures round-trip", async () => {
    const callReply = { body: { candidates: [{ content: { role: "model", parts: [
      { functionCall: { name: "lookup", args: { term: "gamma" } }, thoughtSignature: "opaque-signature" },
      { functionCall: { name: "lookup", args: { term: "delta" } } },
    ] }, finishReason: "STOP" }] } };
    await withFixture([callReply, structuredClone(callReply), structuredClone(callReply), { body: { candidates: [{ content: { parts: [{ text: "done" }] } }] } }], async (base, captured) => {
      const adapter = createComplete({ allowLoopback: true });
      const selected = nativeModel("gemini", base);
      const prompt: Message[] = [{ role: "user", content: "Look up gamma and delta." }];
      const first = await adapter(selected, prompt, 64, signal, undefined, [lookupTool]);
      const replay = await adapter(selected, prompt, 64, signal, undefined, [lookupTool]);
      assert.equal(first.text, "");
      assert.equal(first.toolCalls?.length, 2);
      assert.deepEqual(first.toolCalls?.map((call) => call.arguments), ["{\"term\":\"gamma\"}", "{\"term\":\"delta\"}"]);
      for (const call of first.toolCalls ?? []) assert.match(call.id, /^call_[0-9a-f]{24}$/);
      assert.notEqual(first.toolCalls?.[0].id, first.toolCalls?.[1].id);
      assert.deepEqual(replay.toolCalls, first.toolCalls, "the same request and reply yield the same ids");
      const other = await adapter(selected, [{ role: "user", content: "A different question." }], 64, signal, undefined, [lookupTool]);
      assert.notEqual(other.toolCalls?.[0].id, first.toolCalls?.[0].id, "a different request yields different ids");
      const calls = first.toolCalls ?? [];
      await adapter(selected, [
        ...prompt,
        { role: "assistant", content: "", toolCalls: calls },
        { role: "tool", toolCallId: calls[0].id, content: "third letter" },
        { role: "tool", toolCallId: calls[1].id, content: "fourth letter" },
      ], 64, signal, undefined, [lookupTool]);
      assert.deepEqual((captured[3].body as { contents: unknown[] }).contents.slice(1), [
        { role: "model", parts: [
          { functionCall: { name: "lookup", args: { term: "gamma" } }, thoughtSignature: "opaque-signature" },
          { functionCall: { name: "lookup", args: { term: "delta" } } },
        ] },
        { role: "user", parts: [
          { functionResponse: { name: "lookup", response: { content: "third letter" } } },
          { functionResponse: { name: "lookup", response: { content: "fourth letter" } } },
        ] },
      ]);
    });
  });

  test("Gemini blocked, truncated, malformed and empty replies fail with clear sanitized reasons", async () => {
    await withFixture([
      { body: { promptFeedback: { blockReason: "SAFETY" } } },
      { body: { candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: "partial secret text" }] } }] } },
      { body: { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "cut" }] } }] } },
      { body: { candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] } },
      { body: { candidates: [{ finishReason: "STOP", content: { parts: [] } }] } },
      { body: { candidates: [] } },
      { body: "not json with synthetic-native-key" },
    ], async (base) => {
      const adapter = createComplete({ allowLoopback: true });
      const selected = nativeModel("gemini", base);
      for (const reason of ["blocked-prompt", "blocked-safety", "incomplete-completion", "invalid-tool-call", "missing-text", "missing-text", "invalid-json"]) {
        await assert.rejects(adapter(selected, [{ role: "user", content: "hi" }], 64, signal), (error: Error) => {
          assert.equal(error.message, `Model endpoint returned an invalid or oversized completion (${reason}).`);
          assert.equal(error.message.includes(KEY), false);
          return true;
        });
      }
    });
  });

  test("Gemini schemas drop unsupported keywords but keep parameters with keyword-like names", () => {
    assert.deepEqual(geminiSchema({
      $schema: "x", type: "object", additionalProperties: false,
      properties: { additionalProperties: { type: "string", $id: "y" }, nested: { type: "object", properties: { a: { type: "number" } }, additionalProperties: true } },
    }), {
      type: "object",
      properties: { additionalProperties: { type: "string" }, nested: { type: "object", properties: { a: { type: "number" } } } },
    });
  });

  test("native provider errors are sanitized: no bodies, no keys, only allowlisted slugs; redirects are not followed", async () => {
    await withFixture([
      { status: 401, body: { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${KEY}` } } },
      { status: 429, body: { error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } } },
      { status: 307, headers: { Location: "http://169.254.169.254/latest" }, body: `redirect ${KEY}` },
      { status: 400, body: { error: { message: `API key not valid ${KEY}` } } },
    ], async (base, captured) => {
      const adapter = createComplete({ allowLoopback: true });
      const prompt: Message[] = [{ role: "user", content: "hi" }];
      for (const [api, expected] of [
        ["anthropic", "Model request failed (HTTP 401)."], ["gemini", "Model request failed (HTTP 429 rate-limited)."],
        ["anthropic", "Model request failed (HTTP 307)."], ["gemini", "Model request failed (HTTP 400)."],
      ] as const) {
        await assert.rejects(adapter(nativeModel(api, base), prompt, 64, signal), { message: expected });
      }
      assert.equal(captured.length, 4, "the redirect was not followed");
      for (const record of captured) noKeyIn(record);
    });
  });

  test("native adapters keep loopback opt-in, DNS pinning and timeouts", async () => {
    for (const api of ["anthropic", "gemini"] as const) {
      await assert.rejects(createComplete({ allowLoopback: false })(nativeModel(api, "http://127.0.0.1:9/v1"), [{ role: "user", content: "hi" }], 64, signal),
        { message: /^Loopback endpoints are disabled/ });
      await assert.rejects(discoverModels({ baseUrl: "http://127.0.0.1:9", api, apiKey: KEY }, signal, { allowLoopback: false }),
        { message: /^Loopback endpoints are disabled/ });
      const publicHost = { ...nativeModel(api, "https://provider.example.com") };
      await assert.rejects(createComplete({ resolve: async () => [{ address: "10.0.0.5", family: 4 }] })(publicHost, [{ role: "user", content: "hi" }], 64, signal),
        { message: /blocked or unsafe/ });
      await assert.rejects(discoverModels({ baseUrl: publicHost.baseUrl, api, apiKey: KEY }, signal, { resolve: async () => [{ address: "127.0.0.1", family: 4 }] }),
        { message: /blocked or unsafe/ });
      await assert.rejects(createComplete({ timeoutMs: 15, resolve: () => new Promise(() => {}) })(publicHost, [{ role: "user", content: "hi" }], 64, signal),
        { message: "Model request timed out." });
    }
    // Validated DNS is used once and the original Host header is preserved.
    await withFixture([{ body: { content: [{ type: "text", text: "ok" }] } }], async (base, captured) => {
      const port = new URL(base).port;
      let lookups = 0;
      const adapter = createComplete({ allowLoopback: true, resolve: async () => { lookups++; return [{ address: "127.0.0.1", family: 4 }]; } });
      await adapter(nativeModel("anthropic", `http://localhost:${port}`), [{ role: "user", content: "hi" }], 64, signal);
      assert.equal(lookups, 1);
      assert.equal(captured[0].headers.host, `localhost:${port}`);
    });
  });

  test("native responses keep the size cap and identity encoding", async () => {
    await withFixture([
      { headers: { "Content-Length": String(3_000_000) }, body: "" },
      { headers: { "Content-Encoding": "gzip" }, body: "{}" },
    ], async (base) => {
      const adapter = createComplete({ allowLoopback: true });
      await assert.rejects(adapter(nativeModel("anthropic", base), [{ role: "user", content: "hi" }], 64, signal), /oversized-response/);
      await assert.rejects(adapter(nativeModel("gemini", base), [{ role: "user", content: "hi" }], 64, signal), /unsupported-encoding/);
    });
  });

  test("Anthropic and Gemini model discovery use native routes, headers and filtering", async () => {
    await withFixture([
      { body: { data: [
        { type: "model", id: "fixture-claude", display_name: "Fixture Claude", max_input_tokens: 200_000 },
        { type: "model", id: "fixture-claude", display_name: "Duplicate" },
        { type: "model", id: "fixture-small" },
        { type: "model", id: "\u0000bad" },
      ], has_more: false } },
      { body: { models: [
        { name: "models/fixture-gemini", displayName: "Fixture Gemini", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent", "countTokens"] },
        { name: "models/fixture-embed", displayName: "Embedder", inputTokenLimit: 2048, supportedGenerationMethods: ["embedContent"] },
        { name: "models/fixture-huge", inputTokenLimit: 9_000_000, supportedGenerationMethods: ["generateContent"] },
      ] } },
      { body: { data: [{ id: "compat-model" }] } },
      { body: {} },
    ], async (base, captured) => {
      assert.deepEqual(await discoverModels({ baseUrl: base, apiKey: KEY, api: "anthropic" }, signal, { allowLoopback: true }), [
        { id: "fixture-claude", name: "Fixture Claude", contextWindow: 200_000 },
        { id: "fixture-small", name: "fixture-small" },
      ]);
      assert.equal(captured[0].method, "GET");
      assert.equal(captured[0].url, "/v1/models?limit=1000");
      assert.equal(captured[0].headers["x-api-key"], KEY);
      assert.equal(captured[0].headers["anthropic-version"], "2023-06-01");
      assert.deepEqual(await discoverModels({ baseUrl: `${base}/v1beta`, apiKey: KEY, api: "gemini" }, signal, { allowLoopback: true }), [
        { id: "fixture-gemini", name: "Fixture Gemini", contextWindow: 1_048_576 },
        { id: "fixture-huge", name: "fixture-huge" },
      ]);
      assert.equal(captured[1].url, "/v1beta/models?pageSize=1000");
      assert.equal(captured[1].headers["x-goog-api-key"], KEY);
      // No api means the OpenAI-compatible route with a bearer key.
      assert.deepEqual(await discoverModels({ baseUrl: `${base}/v1`, apiKey: KEY }, signal, { allowLoopback: true }), [{ id: "compat-model", name: "compat-model" }]);
      assert.equal(captured[2].url, "/v1/models");
      assert.equal(captured[2].headers.authorization, `Bearer ${KEY}`);
      assert.deepEqual(await discoverModels({ baseUrl: base, apiKey: KEY, api: "gemini" }, signal, { allowLoopback: true }), []);
      for (const record of captured) noKeyIn(record);
    });
  });

  test("model discovery requests carry the selected api to the discoverer", async () => {
    let seen: ModelConnection | undefined;
    const response = await handlePipelineRequest(sameOrigin({ mode: "models", connection: { baseUrl: "https://api.anthropic.com", apiKey: KEY, api: "anthropic" } }),
      async () => ({ text: "unused" }), async (connection) => { seen = connection; return [{ id: "x", name: "X" }]; });
    assert.equal(response.status, 200);
    assert.equal(seen?.api, "anthropic");
    assert.equal(JSON.stringify(await response.json()).includes(KEY), false);
    const rejected = await handlePipelineRequest(sameOrigin({ mode: "models", connection: { baseUrl: "https://api.anthropic.com", api: "claude" } }),
      async () => ({ text: "unused" }), async () => { throw new Error("must not be called"); });
    assert.equal(rejected.status, 400);
  });

  test("api is validated, restored, exported and matched on import", () => {
    const base = { id: "m", name: "M", model: "fixture", baseUrl: "https://api.anthropic.com", contextWindow: 8192 };
    for (const api of [undefined, "openai", "anthropic", "gemini"]) validateModels([{ ...base, ...(api ? { api } : {}) }]);
    assert.throws(() => validateModels([{ ...base, api: "claude" }]));
    assert.throws(() => validateModels([{ ...base, api: null }]));
    validateModelConnection({ baseUrl: base.baseUrl, api: "gemini" });
    assert.throws(() => validateModelConnection({ baseUrl: base.baseUrl, api: "OpenAI" }));

    const state = initialState();
    state.models = [
      { ...base, id: "claude", api: "anthropic", apiKey: KEY },
      { ...base, id: "gem", baseUrl: "https://generativelanguage.googleapis.com", api: "gemini" },
      { ...base, id: "compat", baseUrl: "https://api.example.com/v1", api: "openai" },
    ];
    const restored = restoreState(serializeState(state));
    assert.deepEqual(restored.models.map((model) => model.api), ["anthropic", "gemini", undefined]);
    assert.equal(restored.models[0].apiKey, KEY);
    const tampered = JSON.parse(serializeState(state));
    tampered.models[0].api = "bogus";
    assert.equal(restoreState(JSON.stringify(tampered)).models[0].api, undefined);

    const graph: PipelineGraph = {
      nodes: [
        { id: "s", type: "start", x: 0, y: 0, label: "Start" },
        { id: "a", type: "model", x: 0, y: 0, label: "A", modelId: "claude" },
        { id: "g", type: "model", x: 0, y: 0, label: "G", modelId: "gem" },
        { id: "o", type: "output", x: 0, y: 0, label: "Out" },
      ],
      edges: [{ id: "e1", from: "s", to: "a", port: "out" }, { id: "e2", from: "a", to: "g", port: "out" }, { id: "e3", from: "g", to: "o", port: "out" }],
    };
    const file = createPipelineFile({ name: "Native", input: "", graph }, state.models, [], [KEY]);
    assert.equal(file.includes(KEY), false);
    assert.deepEqual(parsePipelineFile(file).models.map((model) => model.api), ["anthropic", "gemini"]);
    // A workspace model with the same endpoint and ID but a different api is not reused.
    const imported = importPipelineFile(file, { models: [{ ...base, id: "existing" }], customBlocks: [], pipelines: [] });
    assert.deepEqual(imported.models.map((model) => model.api), [undefined, "anthropic", "gemini"]);
    const reused = importPipelineFile(file, { models: [{ ...base, id: "existing", api: "anthropic" }], customBlocks: [], pipelines: [] });
    assert.equal(reused.models.length, 2);
    assert.equal(reused.pipeline.graph.nodes.find((node) => node.id === "a")?.modelId, "existing");
  });

  test("CLI keys resolve the Anthropic and Gemini host variables and allow generic keys there", () => {
    assert.deepEqual(modelKeyVars({ id: "c", baseUrl: "https://api.anthropic.com" }), ["WHITTLE_KEY_C", "ANTHROPIC_API_KEY", "WHITTLE_API_KEY"]);
    assert.deepEqual(modelKeyVars({ id: "g", baseUrl: "https://generativelanguage.googleapis.com" }), ["WHITTLE_KEY_G", "GEMINI_API_KEY", "GOOGLE_API_KEY", "WHITTLE_API_KEY"]);
    assert.equal(genericKeysAllowed("https://api.anthropic.com/v1", {}), true);
    assert.equal(genericKeysAllowed("https://generativelanguage.googleapis.com/v1beta", {}), true);
    assert.deepEqual(modelKeyVars({ id: "x", baseUrl: "https://anthropic.com.evil.example" }), []);
    const gemini = { id: "g", baseUrl: "https://generativelanguage.googleapis.com" };
    assert.deepEqual(resolveModelKey(gemini, { GEMINI_API_KEY: "gemini-placeholder", GOOGLE_API_KEY: "google-placeholder" }), { key: "gemini-placeholder", variable: "GEMINI_API_KEY" });
    assert.deepEqual(resolveModelKey(gemini, { GOOGLE_API_KEY: "google-placeholder" }), { key: "google-placeholder", variable: "GOOGLE_API_KEY" });
    assert.deepEqual(resolveModelKey(gemini, { GEMINI_API_KEY: " ", GOOGLE_API_KEY: "google-placeholder" }), { key: "google-placeholder", variable: "GOOGLE_API_KEY" });
    assert.deepEqual(resolveModelKey({ id: "c", baseUrl: "https://api.anthropic.com" }, { ANTHROPIC_API_KEY: "anthropic-placeholder", OPENAI_API_KEY: "other" }),
      { key: "anthropic-placeholder", variable: "ANTHROPIC_API_KEY" });
  });

  test("model discovery follows Anthropic has_more/last_id and Gemini nextPageToken pages", async () => {
    await withFixture([
      { body: { data: [{ id: "a-one" }, { id: "a-two" }], has_more: true, last_id: "a-two" } },
      { body: { data: [{ id: "a-two" }, { id: "a-three" }], has_more: false, last_id: "a-three" } },
      { body: { models: [{ name: "models/g-one", supportedGenerationMethods: ["generateContent"] }], nextPageToken: "tok/1+" } },
      { body: { models: [{ name: "models/g-two", supportedGenerationMethods: ["generateContent"] }] } },
      { body: { data: [{ id: "c-one" }], has_more: true, last_id: "c-one" } },
      { body: { data: [{ id: "c-two" }] } },
    ], async (base, captured) => {
      assert.deepEqual((await discoverModels({ baseUrl: base, apiKey: KEY, api: "anthropic" }, signal, { allowLoopback: true })).map((m) => m.id), ["a-one", "a-two", "a-three"]);
      assert.deepEqual(captured.slice(0, 2).map((r) => r.url), ["/v1/models?limit=1000", "/v1/models?limit=1000&after_id=a-two"]);
      assert.deepEqual((await discoverModels({ baseUrl: base, apiKey: KEY, api: "gemini" }, signal, { allowLoopback: true })).map((m) => m.id), ["g-one", "g-two"]);
      assert.deepEqual(captured.slice(2, 4).map((r) => r.url), ["/v1beta/models?pageSize=1000", "/v1beta/models?pageSize=1000&pageToken=tok%2F1%2B"]);
      assert.equal(captured[3].headers["x-goog-api-key"], KEY);
      assert.deepEqual((await discoverModels({ baseUrl: `${base}/v1`, apiKey: KEY }, signal, { allowLoopback: true })).map((m) => m.id), ["c-one", "c-two"]);
      assert.deepEqual(captured.slice(4).map((r) => r.url), ["/v1/models", "/v1/models?after=c-one"]);
      for (const record of captured) noKeyIn(record);
    });
  });

  test("model discovery pagination is capped by page count, model count and repeated cursors", async () => {
    const endless = Array.from({ length: 12 }, (_, page) => ({ body: { data: [{ id: `p${page}` }], has_more: true, last_id: `p${page}` } }));
    await withFixture(endless, async (base, captured) => {
      const found = await discoverModels({ baseUrl: base, apiKey: KEY, api: "anthropic" }, signal, { allowLoopback: true });
      assert.equal(found.length, 10);
      assert.equal(captured.length, 10);
    });
    const page = (offset: number) => Array.from({ length: 600 }, (_, i) => ({ name: `models/m${offset + i}`, supportedGenerationMethods: ["generateContent"] }));
    await withFixture([
      { body: { models: page(0), nextPageToken: "next" } },
      { body: { models: page(600), nextPageToken: "more" } },
      { body: { models: page(1200) } },
    ], async (base, captured) => {
      const found = await discoverModels({ baseUrl: base, apiKey: KEY, api: "gemini" }, signal, { allowLoopback: true });
      assert.equal(found.length, 1000);
      assert.equal(captured.length, 2);
    });
    await withFixture([
      { body: { models: [{ name: "models/x", supportedGenerationMethods: ["generateContent"] }], nextPageToken: "same" } },
      { body: { models: [{ name: "models/y", supportedGenerationMethods: ["generateContent"] }], nextPageToken: "same" } },
      { body: { models: [] } },
    ], async (base, captured) => {
      assert.deepEqual((await discoverModels({ baseUrl: base, api: "gemini" }, signal, { allowLoopback: true })).map((m) => m.id), ["x", "y"]);
      assert.equal(captured.length, 2);
    });
    // A failing later page fails discovery with a sanitized error instead of returning a partial list.
    await withFixture([
      { body: { data: [{ id: "a" }], has_more: true, last_id: "a" } },
      { status: 500, body: { error: "upstream detail" } },
    ], async (base) => {
      await assert.rejects(discoverModels({ baseUrl: base, apiKey: KEY, api: "anthropic" }, signal, { allowLoopback: true }), (error: Error) => !error.message.includes("upstream detail"));
    });
  });

  test("a custom base URL on native presets is used for discovery and completion, keys in headers only", async () => {
    await withFixture([
      { body: { data: [{ id: "fixture-claude" }], has_more: false } },
      { body: { content: [{ type: "text", text: "via gateway" }], stop_reason: "end_turn" } },
      { body: { models: [{ name: "models/fixture-gemini", supportedGenerationMethods: ["generateContent"] }] } },
      { body: { candidates: [{ content: { parts: [{ text: "via proxy" }] }, finishReason: "STOP" }] } },
    ], async (base, captured) => {
      const anthropicBase = `${base}/gateway/anthropic`;
      const geminiBase = `${base}/proxy/gemini`;
      const anthropic = nativeModel("anthropic", anthropicBase);
      const gemini = nativeModel("gemini", geminiBase);
      process.env.PIPELINE_ALLOW_LOOPBACK = "true";
      try { validateModels([anthropic, gemini]); } finally { delete process.env.PIPELINE_ALLOW_LOOPBACK; }
      const prompt: Message[] = [{ role: "user", content: "hi" }];
      assert.equal((await discoverModels({ baseUrl: anthropicBase, apiKey: KEY, api: "anthropic" }, signal, { allowLoopback: true }))[0].id, "fixture-claude");
      assert.equal((await createComplete({ allowLoopback: true })(anthropic, prompt, 64, signal)).text, "via gateway");
      assert.equal((await discoverModels({ baseUrl: geminiBase, apiKey: KEY, api: "gemini" }, signal, { allowLoopback: true }))[0].id, "fixture-gemini");
      assert.equal((await createComplete({ allowLoopback: true })(gemini, prompt, 64, signal)).text, "via proxy");
      assert.deepEqual(captured.map((r) => r.url), [
        "/gateway/anthropic/v1/models?limit=1000", "/gateway/anthropic/v1/messages",
        "/proxy/gemini/v1beta/models?pageSize=1000", "/proxy/gemini/v1beta/models/fixture-gemini:generateContent",
      ]);
      assert.equal(captured[1].headers["x-api-key"], KEY);
      assert.equal(captured[3].headers["x-goog-api-key"], KEY);
      for (const record of captured) noKeyIn(record);
    });
    // Loopback stays opt-in and non-HTTPS public hosts are rejected for native presets too.
    await assert.rejects(discoverModels({ baseUrl: "http://127.0.0.1:9/gw", api: "anthropic", apiKey: KEY }, signal, { allowLoopback: false }));
    assert.throws(() => validateModelConnection({ baseUrl: "http://gateway.example/anthropic", api: "anthropic" }));
    assert.doesNotThrow(() => validateModelConnection({ baseUrl: "https://gateway.example/anthropic", api: "anthropic" }));
  });

  test("CLI key routing for a custom native host: host keys stay on their host, generic keys need opt-in", () => {
    const gateway = { id: "c", baseUrl: "https://llm-gateway.example/anthropic" };
    const env = { ANTHROPIC_API_KEY: "anthropic-placeholder", GEMINI_API_KEY: "gemini-placeholder", WHITTLE_API_KEY: "generic-placeholder", WHITTLE_KEY_C: "model-placeholder" };
    assert.deepEqual(modelKeyVars(gateway, env), []);
    assert.deepEqual(resolveModelKey(gateway, env), {});
    assert.deepEqual(resolveModelKey({ id: "g", baseUrl: "https://llm-gateway.example/gemini" }, env), {});
    const listed = { ...env, WHITTLE_KEY_HOSTS: "llm-gateway.example" };
    assert.deepEqual(modelKeyVars(gateway, listed), ["WHITTLE_KEY_C", "WHITTLE_API_KEY"]);
    assert.deepEqual(resolveModelKey(gateway, listed), { key: "model-placeholder", variable: "WHITTLE_KEY_C" });
    assert.equal(genericKeysAllowed("https://api.anthropic.com.llm-gateway.example", listed), true);
    assert.deepEqual(modelKeyVars({ id: "c", baseUrl: "https://api.anthropic.com.llm-gateway.example" }, {}), []);
    assert.deepEqual(modelKeyVars({ id: "c", baseUrl: "http://127.0.0.1:8080/anthropic" }, {}), [], "this machine only with WHITTLE_KEY_HOSTS=localhost");
    assert.deepEqual(modelKeyVars({ id: "c", baseUrl: "http://127.0.0.1:8080/anthropic" }, { WHITTLE_KEY_HOSTS: "localhost" }), ["WHITTLE_KEY_C", "WHITTLE_API_KEY"]);
  });
}
