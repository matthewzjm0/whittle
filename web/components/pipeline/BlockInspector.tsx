"use client";

import { AUTO_STRATEGY_LABELS, CHECK_OPERATOR_LABELS, checkTargetLabel, DEFAULT_DELEGATED_WORKERS, formatTokenCost, LIMITS, resolveDelegatedModels } from "@/lib/pipeline";
import type { CustomBlockDefinition, DelegationAuto, PipelineGraph, PipelineNode, StudioModel } from "@/lib/pipeline";
import { Field } from "./Field";
import { customBlockKind, customBlockSummary } from "./studio-helpers";
import { ModelToolsFields } from "./ModelToolsFields";
import s from "./studio.module.css";

type BlockInspectorProps = {
  node: PipelineNode;
  /** The definition of a selected custom block, when it still exists. */
  customBlock?: CustomBlockDefinition;
  graph: PipelineGraph;
  models: StudioModel[];
  maxCheckRetries: number;
  busy: boolean;
  changeGraph: (graph: PipelineGraph) => void;
  onDeselect: () => void;
  onAddModel: () => void;
  onEditCustomBlock: (id: string) => void;
  /** A search provider is configured for runs, so Model blocks can use web research. */
  webConfigured: boolean;
};

/** Inspector settings for the selected pipeline block. */
export function BlockInspector({ node, customBlock, graph, models, maxCheckRetries, busy, changeGraph, onDeselect, onAddModel, onEditCustomBlock, webConfigured }: BlockInspectorProps) {
  const delegation = node.type === "delegated" ? resolveDelegatedModels(node, models) : undefined;
  const leaderPool = node.leaderPool ?? [];
  const workerPool = node.workerPool ?? [];

  function updateNode(patch: Partial<PipelineNode>) {
    if (busy) return;
    changeGraph({ ...graph, nodes: graph.nodes.map((n) => n.id === node.id ? { ...n, ...patch } : n) });
  }

  function updateDelegated(patch: Partial<PipelineNode>, remove: Array<keyof PipelineNode> = []) {
    if (busy) return;
    const nodes = graph.nodes.map((item) => {
      if (item.id !== node.id) return item;
      const next = { ...item, ...patch };
      for (const key of remove) delete next[key];
      return next;
    });
    changeGraph({ ...graph, nodes });
  }

  function setModelMode(mode: "single" | "orchestrator" | "worker" | "assembler") {
    if (busy || (node.type !== "model" && node.type !== "delegated")) return;
    if (node.type === "model" && (node.modelMode ?? "single") === mode) return;
    if (node.type === "delegated" && !window.confirm("Convert this legacy Team block? Its internal worker settings will be removed. Connect Worker blocks to the new Orchestrator. You can undo this change.")) return;
    const leader = node.type === "delegated" ? resolveDelegatedModels(node, models).leader?.id : node.modelId;
    const next: PipelineNode = { ...node, type: "model", modelMode: mode, modelId: leader ?? models[0]?.id ?? "" };
    for (const key of ["leaderAuto", "leaderPool", "workerAuto", "workerPool", "workerModelIds", "validatorModelId", "maxWorkers"] as const) delete next[key];
    changeGraph({ ...graph, nodes: graph.nodes.map((item) => item.id === next.id ? next : item) });
  }

  return <fieldset disabled={busy} className={s.fieldset}>
    <span className={s.eyebrow}>{node.type === "delegated" ? "MODEL" : node.type.toUpperCase()} BLOCK</span>
    <Field label="Block name"><input value={node.label} maxLength={128} onChange={(e) => updateNode({ label: e.target.value })} /></Field>
    {(node.type === "model" || node.type === "delegated") && <Field label="Mode" hint={node.type === "delegated" ? "Legacy Team blocks cannot run. Convert this block to Orchestrator and connect Worker blocks." : "Orchestrators assign tasks to directly connected Worker blocks. Workers run in parallel; an Assembler combines their results."}><select value={node.type === "delegated" ? "legacy" : node.modelMode ?? "single"} onChange={(e) => { if (e.target.value !== "legacy") setModelMode(e.target.value as "single" | "orchestrator" | "worker" | "assembler"); }}>{node.type === "delegated" && <option value="legacy">Legacy Team (cannot run)</option>}<option value="single">Single model</option><option value="orchestrator">Orchestrator</option><option value="worker">Worker</option><option value="assembler">Assembler</option></select></Field>}
    {(node.type === "model" || node.type === "agent" || node.type === "delegated" || (node.type === "custom" && customBlock?.action.kind === "model")) && <Field label="Reasoning effort" hint={node.type === "delegated" ? "Applies to all team calls. Support varies by model; reasoning uses output tokens and can increase cost." : "Support varies by model and provider. Reasoning uses output tokens and can increase cost."}>
      <select value={node.effort ?? ""} onChange={(e) => updateNode({ effort: (e.target.value || undefined) as PipelineNode["effort"] })}>
        <option value="">Provider default</option><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="xhigh">Xhigh</option><option value="max">Max</option>
      </select>
    </Field>}
    {node.type === "agent" && <>
      <Field label="Model"><select value={node.modelId ?? ""} onChange={(e) => updateNode({ modelId: e.target.value })}><option value="">Choose a model</option>{models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>
      <Field label="Instructions" hint="Optional. The block's input is always sent as the user message; the chosen model then decides which tools to call, if any."><textarea rows={6} maxLength={LIMITS.templateChars} placeholder="Describe the task the agent should work on..." value={node.prompt ?? ""} onChange={(e) => updateNode({ prompt: e.target.value })} /></Field>
      <ModelToolsFields node={node} webConfigured={webConfigured} updateNode={updateNode} />
      <button type="button" className={s.ghostButton} onClick={() => {
        // Agent blocks are Model blocks with file tools; converting keeps the model, instructions and step limit.
        const next: PipelineNode = { ...node, type: "model", modelMode: "single", tools: { ...node.tools, files: true } };
        changeGraph({ ...graph, nodes: graph.nodes.map((item) => item.id === node.id ? next : item) });
      }}>Convert to a Model block with file tools</button>
    </>}
    {node.type === "model" && <>
      <Field label="Model"><select value={node.modelId ?? ""} onChange={(e) => updateNode({ modelId: e.target.value })}><option value="">Choose a model</option>{models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>
      <Field label="Instructions" hint={node.modelMode === "orchestrator" ? `Connect Worker blocks directly to this block. Connected workers: ${graph.edges.filter((edge) => edge.from === node.id && graph.nodes.some((n) => n.id === edge.to && n.type === "model" && n.modelMode === "worker")).length}.` : node.modelMode === "worker" ? "Receives the assigned task and original input from its Orchestrator." : node.modelMode === "assembler" ? "Receives the joined worker results and combines them into a complete answer." : "Previous block output is always sent as the user message."}><textarea rows={6} maxLength={LIMITS.templateChars} placeholder="Summarize, review, transform..." value={node.prompt ?? ""} onChange={(e) => updateNode({ prompt: e.target.value })} /></Field>
      <ModelToolsFields node={node} webConfigured={webConfigured} updateNode={updateNode} />
      {node.modelMode === "orchestrator" && <div className={s.delegationSection}><span className={s.delegationTitle}>Connected workers</span>{graph.edges.filter((edge) => edge.from === node.id).map((edge) => graph.nodes.find((n) => n.id === edge.to)).filter((n): n is PipelineNode => !!n && n.type === "model" && n.modelMode === "worker").map((worker) => <small key={worker.id}>{worker.label || "Worker"} · {models.find((model) => model.id === worker.modelId)?.name ?? "Model unavailable"}</small>)}</div>}
    </>}
    {node.type === "delegated" && <>
      <Field label="Instructions" hint="Optional instructions for the leader and workers."><textarea rows={6} maxLength={LIMITS.templateChars} placeholder="Describe the task..." value={node.prompt ?? ""} onChange={(e) => updateNode({ prompt: e.target.value })} /></Field>
      <div className={s.delegationSection}>
        <span className={s.delegationTitle}>Leader</span>
        <small>Plans worker roles and synthesizes their reports. Auto ranks your candidate list purely by token cost.</small>
        <Field label="Leader mode"><select value={node.leaderAuto ?? "specific"} onChange={(e) => {
          const value = e.target.value;
          if (value === "specific") updateDelegated({ modelId: node.modelId ?? models[0]?.id ?? "" }, ["leaderAuto"]);
          else updateDelegated({ leaderAuto: value as DelegationAuto, ...(leaderPool.length ? {} : { leaderPool: models.map((model) => model.id) }) }, ["modelId"]);
        }}>
          <option value="specific">Specific model</option>
          <option value="cheap">Auto · cheapest</option>
          <option value="value">Auto · cost effective</option>
          <option value="performance">Auto · strongest</option>
        </select></Field>
        {node.leaderAuto === undefined
          ? <Field label="Leader model"><select value={node.modelId ?? ""} onChange={(e) => updateDelegated({ modelId: e.target.value })}><option value="">Choose a model</option>{models.map((m) => <option key={m.id} value={m.id}>{m.name} · {formatTokenCost(m)}</option>)}</select></Field>
          : <>
            <details className={s.poolMenu}>
              <summary>Choose the leader model list · {leaderPool.length} selected</summary>
              <div className={s.poolList}>{models.map((model) => <label key={model.id} className={s.workerModelOption}>
                <input type="checkbox" checked={leaderPool.includes(model.id)} onChange={(e) => updateDelegated({ leaderPool: e.target.checked ? [...leaderPool, model.id] : leaderPool.filter((id) => id !== model.id) })} />
                <span><strong>{model.name}</strong><small>{model.model} · {formatTokenCost(model)}</small></span>
              </label>)}
                {models.length === 0 && <p>No models are configured yet.</p>}
              </div>
            </details>
            <p className={s.resolvedNote}>Auto uses the <strong>{AUTO_STRATEGY_LABELS[node.leaderAuto]}</strong> candidate: {delegation?.leader?.name ?? "no usable candidates"}</p>
          </>}
      </div>
      <div className={s.delegationSection}>
        <span className={s.delegationTitle}>Workers</span>
        <small>AI-created workers run in parallel. Auto picks one model for every worker from your candidate list.</small>
        <Field label="Worker mode"><select value={node.workerAuto ?? "specific"} onChange={(e) => {
          const value = e.target.value;
          if (value === "specific") updateDelegated({ workerModelIds: node.workerModelIds?.length ? node.workerModelIds : models.map((model) => model.id) }, ["workerAuto"]);
          else updateDelegated({ workerAuto: value as DelegationAuto, ...(workerPool.length ? {} : { workerPool: models.map((model) => model.id) }) }, ["workerModelIds"]);
        }}>
          <option value="specific">Specific models</option>
          <option value="cheap">Auto · cheapest</option>
          <option value="value">Auto · cost effective</option>
          <option value="performance">Auto · strongest</option>
        </select></Field>
        {node.workerAuto === undefined
          ? <div className={s.workerModelChooser}>
            <span className={s.workerModelTitle}>Allowed worker models</span>
            <small>The coordinator assigns each generated worker to one of these models.</small>
            {models.map((model) => <label key={model.id} className={s.workerModelOption}>
              <input type="checkbox" checked={(node.workerModelIds ?? []).includes(model.id)} onChange={(e) => {
                const selected = (node.workerModelIds ?? []).filter((id) => models.some((item) => item.id === id));
                updateDelegated({ workerModelIds: e.target.checked ? [...selected, model.id] : selected.filter((id) => id !== model.id) });
              }} />
              <span><strong>{model.name}</strong><small>{model.model} · {formatTokenCost(model)}</small></span>
            </label>)}
            {models.length === 0 && <><p>No models are configured yet.</p><button type="button" className={s.ghostButton} onClick={() => onAddModel()}>+ Add a model</button></>}
          </div>
          : <>
            <details className={s.poolMenu}>
              <summary>Choose the worker model list · {workerPool.length} selected</summary>
              <div className={s.poolList}>{models.map((model) => <label key={model.id} className={s.workerModelOption}>
                <input type="checkbox" checked={workerPool.includes(model.id)} onChange={(e) => updateDelegated({ workerPool: e.target.checked ? [...workerPool, model.id] : workerPool.filter((id) => id !== model.id) })} />
                <span><strong>{model.name}</strong><small>{model.model} · {formatTokenCost(model)}</small></span>
              </label>)}
                {models.length === 0 && <p>No models are configured yet.</p>}
              </div>
            </details>
            <p className={s.resolvedNote}>Auto uses the <strong>{AUTO_STRATEGY_LABELS[node.workerAuto]}</strong> candidate: {delegation?.workers[0]?.name ?? "no usable candidates"}</p>
          </>}
      </div>
      <div className={s.delegationSection}>
        <span className={s.delegationTitle}>Validator</span>
        <small>Reviews and corrects the coordinator&apos;s complete draft. This is static model review; code is not executed.</small>
        <Field label="Validator model"><select value={node.validatorModelId ?? ""} onChange={(e) => updateDelegated({ validatorModelId: e.target.value || undefined })}>
          <option value="">Use leader model{delegation?.leader ? ` · ${delegation.leader.name}` : ""}</option>
          {models.map((m) => <option key={m.id} value={m.id}>{m.name} · {formatTokenCost(m)}</option>)}
        </select></Field>
      </div>
      <Field label="Worker cap" hint={`Ceiling only. The leader chooses the exact count from 1 to ${node.maxWorkers ?? DEFAULT_DELEGATED_WORKERS}; the hard limit is ${LIMITS.delegatedWorkers}.`}><input type="number" min={1} max={LIMITS.delegatedWorkers} value={node.maxWorkers ?? DEFAULT_DELEGATED_WORKERS} onChange={(e) => updateNode({ maxWorkers: Math.max(1, Math.min(LIMITS.delegatedWorkers, Number(e.target.value) || 1)) })} /></Field>
      <p className={s.delegationNote}>The leader plans parallel work and assembles a draft for the validator. Worker output requests share an 8,192-token budget; coordinator and validator requests are capped at 8,192 tokens each. Validation is text-only and cannot run code. Auto modes rank models by token cost. Each run uses one planning call, one per worker, one synthesis call, and one validator call; planning may retry once.</p>
    </>}
    {node.type === "condition" && <>
      <Field label="Comparison"><select value={node.condition ?? "contains"} onChange={(e) => updateNode({ condition: e.target.value as PipelineNode["condition"] })}><option value="contains">Contains</option><option value="not-contains">Does not contain</option><option value="equals">Equals</option></select></Field>
      <Field label="Literal text" hint="Case-sensitive. Matching output takes pass; otherwise fail. No invented confidence scores."><input value={node.value ?? ""} maxLength={LIMITS.templateChars} onChange={(e) => updateNode({ value: e.target.value })} /></Field>
    </>}
    {node.type === "check" && (() => {
      const operator = node.checkOperator ?? "contains";
      const variableTarget = operator === "var-equal" || operator === "var-gt" || operator === "var-lt";
      return <>
        <Field label="Test" hint="Runs against the previous block's output. The fail edge re-runs an earlier block until the test passes or this block's retry budget is spent.">
          <select value={operator} onChange={(e) => updateNode({ checkOperator: e.target.value as PipelineNode["checkOperator"] })}>
            {Object.entries(CHECK_OPERATOR_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        {operator !== "non-empty" && <Field label={checkTargetLabel(operator)} hint={variableTarget
          ? "Name of an existing variable; the comparison is variable against the incoming output."
          : "Case-sensitive. Matching output takes pass; otherwise fail."}><input value={node.value ?? ""} maxLength={variableTarget ? 64 : 2048} onChange={(e) => updateNode({ value: e.target.value })} /></Field>}
        <Field label="Max retries on fail" hint={`Optional per-block retry budget for the fail edge, instead of the workspace default (${maxCheckRetries}). Leave blank to use the Settings value.`}>
          <input type="number" min={1} max={LIMITS.checkRetries} value={node.checkRetries ?? ""} placeholder={`Settings default (${maxCheckRetries})`}
            onChange={(e) => {
              const text = e.target.value;
              updateNode({ checkRetries: text === "" ? undefined : Math.max(1, Math.min(LIMITS.checkRetries, Number(text) || 1)) });
            }} />
        </Field>
        {operator === "non-empty" && <p className={s.sidebarHint}>Non-empty passes when the previous output is not blank.</p>}
      </>;
    })()}
    {node.type === "variable" && <>
      <Field label="Variable name" hint="Use letters, numbers, and underscores. Start with a letter or underscore."><input value={node.variable ?? ""} maxLength={64} onChange={(e) => updateNode({ variable: e.target.value })} /></Field>
      <Field label="Value template"><textarea rows={4} value={node.value ?? ""} maxLength={LIMITS.templateChars} onChange={(e) => updateNode({ value: e.target.value })} /></Field>
    </>}
    {node.type === "output" && <Field label="Output template (optional)" hint="Leave empty to return the previous value."><textarea rows={4} value={node.prompt ?? ""} maxLength={LIMITS.templateChars} onChange={(e) => {
      const nodes = graph.nodes.map((n) => { if (n.id !== node.id) return n; const next = { ...n }; if (e.target.value) next.prompt = e.target.value; else delete next.prompt; return next; }); changeGraph({ ...graph, nodes });
    }} /></Field>}
    {node.type === "custom" && (customBlock
      ? <div className={s.customInspector}>
        <span className={s.customType}>{customBlockKind(customBlock)}</span>
        <strong>{customBlock.name}</strong>
        <p>{customBlockSummary(customBlock, models)}</p>
        {customBlock.action.kind === "model" && <><span className={s.customInstructionLabel}>Model instructions</span><pre>{customBlock.action.prompt || "No additional instructions."}</pre><small>Conversation system instructions are prepended only for chat runs.</small></>}
        <button type="button" className={s.ghostButton} onClick={() => onEditCustomBlock(customBlock.id)}>Edit custom block</button>
      </div>
      : <p className={s.emptyNote}>This custom block definition is missing. Restore it in the Custom blocks library before running the pipeline.</p>)}
    {node.type === "start" && <p className={s.emptyNote}>The pipeline input enters here. Connect this block to a model or another block to begin.</p>}
    {["model", "agent", "variable", "output"].includes(node.type) && <p className={s.templateHelp}>Templates: <code>{"{{input}}"}</code> original input, <code>{"{{value}}"}</code> previous output, or a named variable such as <code>{"{{result}}"}</code>. Blocks with saved output names store their output in those variables automatically.</p>}
    <button className={s.dangerButton} onClick={() => { changeGraph({ nodes: graph.nodes.filter((n) => n.id !== node.id), edges: graph.edges.filter((e) => e.from !== node.id && e.to !== node.id) }); onDeselect(); }}>Delete block</button>
  </fieldset>;
}
