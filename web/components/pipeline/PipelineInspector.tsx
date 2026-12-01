"use client";

import { webResearchRequest } from "./web-research-settings";
import type { CustomBlockDefinition, PipelineGraph, PipelineNode } from "@/lib/pipeline";
import { BlockInspector } from "./BlockInspector";
import { Field } from "./Field";
import { WORKER_INPUT_HISTORY } from "./studio-helpers";
import type { WorkerInput } from "./studio-helpers";
import { PIPELINE_TEXT_LIMITS } from "./studio-state";
import type { SavedPipeline, StudioState } from "./studio-state";
import s from "./studio.module.css";

type PipelineInspectorProps = {
  /** The selected block; without one the pipeline's details are shown. */
  node?: PipelineNode;
  customBlock?: CustomBlockDefinition;
  state: StudioState;
  activePipeline?: SavedPipeline;
  busy: boolean;
  /** A chat run is in progress, so worker input is live. */
  running: boolean;
  changeGraph: (graph: PipelineGraph) => void;
  onDeselect: () => void;
  onAddModel: () => void;
  onEditCustomBlock: (id: string) => void;
  onDetailsChange: (patch: { description?: string; exampleInput?: string }) => void;
  workerInputs: WorkerInput[];
  output?: string;
  graphErrors: string[];
};

/** The Pipelines tab inspector: block settings or pipeline details, worker input, step output and the graph check. */
export function PipelineInspector({ node, customBlock, state, activePipeline, busy, running, changeGraph, onDeselect, onAddModel, onEditCustomBlock, onDetailsChange, workerInputs, output, graphErrors }: PipelineInspectorProps) {
  return <>
    {node ? <BlockInspector node={node} customBlock={customBlock} graph={state.graph} models={state.models} maxCheckRetries={state.maxCheckRetries}
      busy={busy} changeGraph={changeGraph} onDeselect={onDeselect} onAddModel={onAddModel} onEditCustomBlock={onEditCustomBlock}
      webConfigured={(webResearchRequest(state.webResearch)?.provider ?? "none") !== "none"} />
     : <fieldset disabled={busy} className={s.fieldset} aria-label="Pipeline details">
      <span className={s.eyebrow}>PIPELINE DETAILS</span>
      <Field label="Description" hint="One or two sentences on what this pipeline does and when to use it. Agents read this to choose a pipeline, and search uses it.">
        <textarea rows={3} maxLength={PIPELINE_TEXT_LIMITS.description} placeholder="e.g. Turns a topic or outline into a 10-slide presentation (PPTX)." value={activePipeline?.description ?? ""} onChange={(e) => onDetailsChange({ description: e.target.value })} />
      </Field>
      <Field label="Example input" hint="A typical input. Agents shape their input like this; people see what to send.">
        <textarea rows={4} maxLength={PIPELINE_TEXT_LIMITS.exampleInput} placeholder="e.g. Q3 results for the sales team: revenue up 12%, two new regions, hiring plan." value={activePipeline?.exampleInput ?? ""} onChange={(e) => onDetailsChange({ exampleInput: e.target.value })} />
      </Field>
      <p className={s.emptyNote}>Select a block to configure its model, instructions, or branching rules.</p>
    </fieldset>}
    {workerInputs.length > 0 && <section className={s.workerInputs} aria-label="Worker input">
      <div className={s.sectionTitle}>Worker input <span>{running ? "LIVE" : "LAST RUN"}</span></div>
      <small>Last {WORKER_INPUT_HISTORY} requests per worker, kept in page memory for this run. Inputs can contain private conversation text.</small>
      {workerInputs.map((entry, index) => <div key={`${index}:${entry.branchId ?? "1"}`} className={s.workerInputEntry}>
        <strong>Assignment {index + 1}{entry.branchId ? ` · branch ${entry.branchId}` : ""}</strong>
        <pre>{entry.assignment}</pre>
        <details><summary>Full request prepared for worker</summary>{entry.messages.map((message, messageIndex) => <div key={messageIndex}><strong>{message.role === "system" ? "System instructions" : message.role === "user" ? "User input (task and original input)" : message.role}</strong><pre>{message.content}</pre></div>)}</details>
      </div>)}
    </section>}
    {output !== undefined && <div className={s.stepOutput}><div className={s.sectionTitle}>Step output</div><pre>{output || "(empty)"}</pre></div>}
    <div className={s.validation}><span className={s.sectionTitle}>Graph check</span>{graphErrors.length ? graphErrors.map((item) => <p key={item}>{item}</p>) : <p className={s.valid}>Connected and ready to run.</p>}<small>Only connected blocks execute. Conditions and Checks follow one branch. Check fail edges can loop back; retries are bounded by the Settings limit.</small></div>
  </>;
}
