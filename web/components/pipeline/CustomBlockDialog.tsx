import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  actionTakesApiKey, CHECK_OPERATOR_LABELS, checkTargetLabel, FETCH_DEFAULT_MAX_CHARS, FETCH_MAX_MAX_CHARS, FETCH_MIN_MAX_CHARS, LIMITS,
  SEARCH_DEFAULT_COUNT, SEARCH_MAX_COUNT, validateCustomBlocks, WEB_TEMPLATE_CHARS,
} from "@/lib/pipeline";
import type { CheckOperator, CustomBlockDefinition, StudioModel } from "@/lib/pipeline";
import { Field } from "./Field";
import s from "./studio.module.css";

type HttpAction = Extract<CustomBlockDefinition["action"], { kind: "http" }>;
type FetchAction = Extract<CustomBlockDefinition["action"], { kind: "fetch" }>;
type SearchAction = Extract<CustomBlockDefinition["action"], { kind: "search" }>;

/** Omits defaults, so saved Fetch page blocks stay minimal. */
function fetchAction(action: FetchAction): FetchAction {
  const next: FetchAction = { kind: "fetch" };
  const template = action.urlTemplate?.trim();
  if (template && template !== "{{value}}") next.urlTemplate = template;
  if (action.maxChars !== undefined && action.maxChars !== FETCH_DEFAULT_MAX_CHARS) next.maxChars = action.maxChars;
  return next;
}

/** Brave never carries a base URL; SearXNG always does. */
function searchAction(action: SearchAction): SearchAction {
  const next: SearchAction = { kind: "search", provider: action.provider };
  const template = action.queryTemplate?.trim();
  if (template && template !== "{{value}}") next.queryTemplate = template;
  if (action.count !== undefined && action.count !== SEARCH_DEFAULT_COUNT) next.count = action.count;
  if (action.provider === "searxng") next.baseUrl = (action.baseUrl ?? "").trim().replace(/\/+$/, "");
  return next;
}

function formatHeaders(headers: Record<string, string> | undefined): string {
  return Object.entries(headers ?? {}).map(([name, value]) => `${name}: ${value}`).join("\n");
}

function parseHeaders(text: string): Record<string, string> | string {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length > LIMITS.customHeaders) return `Use at most ${LIMITS.customHeaders} additional headers.`;
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  for (const line of lines) {
    const separator = line.indexOf(":");
    if (separator <= 0) return "Write each additional header as Name: Value.";
    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (seen.has(name.toLowerCase())) return `The ${name} header is listed twice.`;
    seen.add(name.toLowerCase());
    headers[name] = value;
  }
  return headers;
}

/** Rebuilds the HTTP action so cleared optional fields are omitted rather than sent as empty strings. */
function httpAction(action: HttpAction, headers: Record<string, string>): HttpAction {
  const next: HttpAction = { kind: "http", method: action.method, url: action.url.trim() };
  if (action.bodyTemplate) next.bodyTemplate = action.bodyTemplate;
  if (action.responsePath) next.responsePath = action.responsePath;
  if (action.authHeader) next.authHeader = action.authHeader;
  if (action.authPrefix) next.authPrefix = action.authPrefix;
  if (Object.keys(headers).length) next.headers = headers;
  return next;
}

/** Where a block's key is sent: the HTTP API host, or Brave Search. */
function keyTarget(action: CustomBlockDefinition["action"]): string | undefined {
  if (action.kind === "search") return action.provider === "brave" ? "brave" : undefined;
  if (action.kind !== "http") return undefined;
  try { return new URL(action.url).host.toLowerCase(); } catch { return action.url; }
}

export function CustomBlockDialog({ existing, models, onSave, onClose, onDelete }: { existing?: CustomBlockDefinition; models: StudioModel[]; onSave: (block: CustomBlockDefinition) => void; onClose: () => void; onDelete: (id: string) => void }) {
  const [name, setName] = useState(existing?.name ?? "");
  const [action, setAction] = useState<CustomBlockDefinition["action"]>(existing?.action ?? { kind: "check", operator: "contains", value: "" });
  const [headersText, setHeadersText] = useState(existing?.action?.kind === "http" ? formatHeaders(existing.action.headers) : "");
  const [apiKey, setApiKey] = useState(existing?.apiKey ?? "");
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialogRef.current?.showModal(); }, []);

  function changeKind(kind: CustomBlockDefinition["action"]["kind"]) {
    switch (kind) {
      case "check": setAction({ kind, operator: "contains", value: "" }); break;
      case "model": setAction({ kind, modelId: models[0]?.id ?? "", prompt: "" }); break;
      case "template": setAction({ kind, template: "{{value}}" }); break;
      case "math": setAction({ kind, operation: "add", operand: 0 }); break;
      case "http": setAction({ kind, method: "GET", url: "", bodyTemplate: "", responsePath: "", authHeader: "Authorization", authPrefix: "Bearer " }); setHeadersText(""); break;
      case "fetch": setAction({ kind }); break;
      case "search": setAction({ kind, provider: "searxng", baseUrl: "" }); break;
      case "cost": setAction({ kind }); break;
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!name.trim()) { setError("Enter a name for this custom block."); return; }
    if (action.kind === "model" && (!models.some((model) => model.id === action.modelId) || !action.prompt.trim())) {
      setError("Choose a configured model and enter its instructions."); return;
    }
    if (action.kind === "template" && action.template.length > LIMITS.templateChars) {
      setError("The text template is too long."); return;
    }
    if (action.kind === "math" && !Number.isFinite(action.operand)) {
      setError("Enter a valid numeric operand."); return;
    }
    let finalAction = action;
    if (action.kind === "http") {
      try {
        const url = new URL(action.url);
        if (!["http:", "https:"].includes(url.protocol)) throw new Error();
      } catch { setError("Enter a complete HTTP or HTTPS URL."); return; }
      if (action.bodyTemplate && action.bodyTemplate.length > LIMITS.templateChars) { setError("The JSON body template is too long."); return; }
      const headers = parseHeaders(headersText);
      if (typeof headers === "string") { setError(headers); return; }
      finalAction = httpAction(action, headers);
    }
    if (action.kind === "fetch") {
      if (action.maxChars !== undefined && !(Number.isInteger(action.maxChars) && action.maxChars >= FETCH_MIN_MAX_CHARS && action.maxChars <= FETCH_MAX_MAX_CHARS)) {
        setError(`Keep between ${FETCH_MIN_MAX_CHARS} and ${FETCH_MAX_MAX_CHARS} characters.`); return;
      }
      finalAction = fetchAction(action);
    }
    if (action.kind === "search") {
      if (action.provider === "searxng") {
        try {
          const url = new URL((action.baseUrl ?? "").trim());
          if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash) throw new Error();
        } catch { setError("Enter the SearXNG address, for example https://search.example.org or http://localhost:8888."); return; }
      }
      finalAction = searchAction(action);
    }
    const keyed = actionTakesApiKey(finalAction);
    if (keyed && apiKey && !/^[\x21-\x7e]*$/.test(apiKey)) { setError("The API key contains spaces or invalid characters."); return; }
    // A key belongs to one service: if the block now points somewhere else, ask for the key again instead of
    // sending the old one to the new host (the model dialog does the same when an endpoint changes).
    if (keyed && apiKey && existing?.apiKey === apiKey && keyTarget(existing.action) !== keyTarget(finalAction)) {
      setApiKey("");
      setError("This block now points at a different service, so its API key was cleared. Enter the key for the new service.");
      return;
    }
    const block: CustomBlockDefinition = { id: existing?.id ?? crypto.randomUUID(), name: name.trim(), action: finalAction,
      ...(keyed && apiKey ? { apiKey } : {}),
    };
    try { validateCustomBlocks([block]); }
    catch {
      setError(finalAction.kind === "search" && finalAction.provider === "searxng"
        ? "The SearXNG address must use HTTPS on a public host, or http://localhost on this machine. Private network addresses are blocked."
        : "Check the action fields. HTTP URLs, response paths, headers, and API keys must use supported formats.");
      return;
    }
    onSave(block);
  }

  return <dialog ref={dialogRef} className={s.modelDialog} onCancel={(event) => { event.preventDefault(); onClose(); }} aria-labelledby="custom-block-dialog-title">
    <form onSubmit={submit}>
      <div className={s.dialogHeading}><div><span className={s.eyebrow}>REUSABLE WORKFLOW STEP</span><h2 id="custom-block-dialog-title">{existing ? "Edit custom block" : "Create a custom block"}</h2></div><button type="button" className={s.closeButton} onClick={onClose} aria-label="Close custom block settings">&times;</button></div>
      <p className={s.dialogIntro}>Build a reusable step: a Check that tests output and can loop back on failure, an explicit HTTP API call, a web search, a page fetch, or accumulated model cost. Older Model step, Text template, and Number operation blocks keep working and stay editable.</p>
      <Field label="Block name"><input autoFocus required value={name} maxLength={100} placeholder="Research or Quality gate" onChange={(event) => setName(event.target.value)} /></Field>
      <Field label="Action"><select value={action.kind} onChange={(event) => changeKind(event.target.value as CustomBlockDefinition["action"]["kind"])}>
        <option value="check">Check</option><option value="http">HTTP API</option><option value="search">Web search</option><option value="fetch">Fetch page</option><option value="cost">Cost so far</option>
        {(action.kind === "model" || action.kind === "template" || action.kind === "math")
          && <option value={action.kind}>{action.kind === "model" ? "Model step" : action.kind === "template" ? "Text / template" : "Number operation"}</option>}
      </select></Field>
      {action.kind === "check" && (() => {
        const operator = action.operator;
        const variableTarget = operator === "var-equal" || operator === "var-gt" || operator === "var-lt";
        return <>
          <Field label="Test" hint="Runs against the previous block's output. Wire the fail edge back to an earlier block so the run retreads it until the test passes or the retry budget is spent.">
            <select value={operator} onChange={(event) => setAction({ ...action, operator: event.target.value as CheckOperator })}>
              {Object.entries(CHECK_OPERATOR_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </Field>
          {operator !== "non-empty" && <Field label={checkTargetLabel(operator)} hint={variableTarget
            ? "Name of an existing variable; the comparison is variable against the incoming output."
            : "Case-sensitive. Matching output takes pass; otherwise fail."}><input value={action.value ?? ""} maxLength={variableTarget ? 64 : LIMITS.checkTargetChars} placeholder={variableTarget ? "answer" : operator === "regex" ? "^OK" : "good"} onChange={(event) => setAction({ ...action, value: event.target.value })} /></Field>}
          <Field label="Max retries on fail (optional)" hint="Fail-edge attempts for this block before the run stops with an error. Leave blank to use the workspace default from Settings.">
            <input type="number" min={1} max={LIMITS.checkRetries} value={action.retries ?? ""} placeholder="Workspace default"
              onChange={(event) => {
                const text = event.target.value;
                setAction({ ...action, retries: text === "" ? undefined : Math.max(1, Math.min(LIMITS.checkRetries, Number(text) || 1)) });
              }} />
          </Field>
          <p className={s.dialogHint}>Operators that compare numbers or lengths treat a non-numeric comparison as a fail. Regex patterns are compiled once per run and must be valid.</p>
        </>;
      })()}
      {action.kind === "model" && <>
        <Field label="Model"><select required value={action.modelId} onChange={(event) => setAction({ ...action, modelId: event.target.value })}><option value="">Choose a model</option>{models.map((model) => <option key={model.id} value={model.id}>{model.name} ({model.model})</option>)}</select></Field>
        <Field label="Instructions" hint="Sent to this model as system instructions. Refer to {{input}}, {{value}}, or a named variable."><textarea required rows={7} maxLength={LIMITS.templateChars} value={action.prompt} placeholder="Research the question carefully. Separate verified details from assumptions and remaining uncertainty." onChange={(event) => setAction({ ...action, prompt: event.target.value })} /></Field>
        <p className={s.dialogHint}>This named Model step is the only custom action that calls a model. Prompt-only model steps do not automatically browse or search the web. For research, put a Web search or Fetch page block before it, or use an HTTP block to call an explicit research API.</p>
      </>}
      {action.kind === "template" && <Field label="Text template" hint="Rendered with the incoming value and named variables. No model is called."><textarea required rows={7} maxLength={LIMITS.templateChars} value={action.template} placeholder="Result: {{value}}" onChange={(event) => setAction({ ...action, template: event.target.value })} /></Field>}
      {action.kind === "math" && <>
        <Field label="Operation"><select value={action.operation} onChange={(event) => setAction({ ...action, operation: event.target.value as typeof action.operation })}><option value="add">Add</option><option value="subtract">Subtract</option><option value="multiply">Multiply</option><option value="divide">Divide</option></select></Field>
        <Field label="Operand" hint="Applied to the numeric incoming value. Division by zero is rejected by the runner."><input required type="number" step="any" value={action.operand} onChange={(event) => setAction({ ...action, operand: Number(event.target.value) })} /></Field>
      </>}
      {action.kind === "http" && <>
        <p className={s.dialogHint}>HTTP blocks make an explicit API call to the URL below. They do not execute arbitrary code or invoke a model.</p>
        <Field label="Method"><select value={action.method} onChange={(event) => setAction({ ...action, method: event.target.value as typeof action.method })}><option>GET</option><option>POST</option><option>PUT</option><option>PATCH</option><option>DELETE</option></select></Field>
        <Field label="Request URL"><input required type="url" value={action.url} maxLength={2048} placeholder="https://api.example.com/v1/search" onChange={(event) => setAction({ ...action, url: event.target.value })} /></Field>
        <Field label="JSON body template (optional)" hint="Used with methods that accept a body. The rendered request body must be valid JSON."><textarea rows={5} maxLength={LIMITS.templateChars} value={action.bodyTemplate ?? ""} placeholder={'{\n  "query": "{{value}}"\n}'} onChange={(event) => setAction({ ...action, bodyTemplate: event.target.value })} /></Field>
        <Field label="Response path (optional)" hint="Dot-separated path to the response value, for example data.results. Leave blank for the full response."><input value={action.responsePath ?? ""} maxLength={512} placeholder="data.results" onChange={(event) => setAction({ ...action, responsePath: event.target.value })} /></Field>
        <Field label="Auth header name (optional)"><input value={action.authHeader ?? ""} maxLength={128} placeholder="Authorization" onChange={(event) => setAction({ ...action, authHeader: event.target.value })} /></Field>
        <Field label="Auth header prefix (optional)" hint="For example, Bearer followed by a space."><input value={action.authPrefix ?? ""} maxLength={128} placeholder="Bearer " onChange={(event) => setAction({ ...action, authPrefix: event.target.value })} /></Field>
        <Field label="Additional request headers (optional)" hint="One Name: Value per line, for APIs that require a fixed header. Notion needs Notion-Version: 2026-03-11. These are saved with the block, so never put a secret here; use the API key field for credentials."><textarea rows={3} value={headersText} placeholder={"Notion-Version: 2026-03-11"} onChange={(event) => setHeadersText(event.target.value)} /></Field>
        <Field label="API key" hint="Password stored in memory only; never saved or exported. After a page reload, edit this block and re-enter the key."><input type="password" autoComplete="new-password" spellCheck={false} value={apiKey} maxLength={4096} onChange={(event) => setApiKey(event.target.value)} /></Field>
      </>}
      {action.kind === "search" && <>
        <p className={s.dialogHint}>Searches the web and outputs a numbered list of results: title, URL and snippet. Wire it into a Fetch page block to read the top result, then into a model step to summarize.</p>
        <Field label="Search service"><select value={action.provider} onChange={(event) => setAction({ ...action, provider: event.target.value as SearchAction["provider"] })}><option value="searxng">SearXNG (self-hosted, no key)</option><option value="brave">Brave Search API (needs a key)</option></select></Field>
        {action.provider === "searxng" && <Field label="SearXNG address" hint="The instance must allow the JSON format (search.formats includes json in settings.yml). Remote instances need HTTPS. For SearXNG on the same machine as Whittle, use http://localhost:PORT and start Whittle with PIPELINE_ALLOW_LOOPBACK=true. LAN addresses such as 192.168.x.x are always blocked."><input required value={action.baseUrl ?? ""} maxLength={2048} placeholder="http://localhost:8888" onChange={(event) => setAction({ ...action, baseUrl: event.target.value })} /></Field>}
        <Field label="Query (optional)" hint="Rendered with {{value}}, {{input}} or a named variable; whitespace is collapsed. Leave blank to search for the incoming value."><input value={action.queryTemplate ?? ""} maxLength={WEB_TEMPLATE_CHARS} placeholder="{{value}}" onChange={(event) => setAction({ ...action, queryTemplate: event.target.value })} /></Field>
        <Field label="Number of results" hint={`1 to ${SEARCH_MAX_COUNT}.`}><input type="number" min={1} max={SEARCH_MAX_COUNT} value={action.count ?? SEARCH_DEFAULT_COUNT}
          onChange={(event) => setAction({ ...action, count: Math.max(1, Math.min(SEARCH_MAX_COUNT, Math.round(Number(event.target.value)) || 1)) })} /></Field>
        {action.provider === "brave" && <Field label="Brave Search API key" hint="Sent only to api.search.brave.com as X-Subscription-Token. Stored in memory only; never saved or exported. After a page reload, edit this block and re-enter the key. The CLI reads WHITTLE_BLOCK_KEY_<BLOCK_ID>."><input type="password" autoComplete="new-password" spellCheck={false} value={apiKey} maxLength={4096} onChange={(event) => setApiKey(event.target.value)} /></Field>}
      </>}
      {action.kind === "fetch" && <>
        <p className={s.dialogHint}>Downloads one web page with GET and outputs its readable text, title and final URL. Scripts never run. Only HTTPS pages on public hosts are fetched; up to 3 redirects are followed and each one is checked again. Accepts HTML, plain text and JSON.</p>
        <Field label="URL (optional)" hint="Rendered with {{value}}, {{input}} or a named variable. If the result is not a bare URL, the first URL in it is used, so search results can be wired straight in. Leave blank to use the incoming value."><input value={action.urlTemplate ?? ""} maxLength={WEB_TEMPLATE_CHARS} placeholder="{{value}}" onChange={(event) => setAction({ ...action, urlTemplate: event.target.value })} /></Field>
        <Field label="Keep at most (characters)" hint={`Longer pages are cut, with a note saying so. ${FETCH_MIN_MAX_CHARS} to ${FETCH_MAX_MAX_CHARS}.`}><input type="number" min={FETCH_MIN_MAX_CHARS} max={FETCH_MAX_MAX_CHARS} step={500} value={action.maxChars ?? FETCH_DEFAULT_MAX_CHARS}
          onChange={(event) => setAction({ ...action, maxChars: Math.round(Number(event.target.value)) || FETCH_DEFAULT_MAX_CHARS })} /></Field>
      </>}
      {action.kind === "cost" && <p className={s.dialogHint}>Uses exact per-call USD cost when the provider reports it. If any model step omits cost, this outputs Unknown. It does not query your account balance.</p>}
      {error && <p className={s.formError} role="alert">{error}</p>}
      <div className={s.dialogActions}>{existing && <button type="button" className={s.dangerButton} onClick={() => onDelete(existing.id)}>Remove block</button>}<button type="button" className={s.ghostButton} onClick={onClose}>Cancel</button><button className={s.primaryButton}>{existing ? "Save changes" : "Create block"}</button></div>
    </form>
  </dialog>;
}
