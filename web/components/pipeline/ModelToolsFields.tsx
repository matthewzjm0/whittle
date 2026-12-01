"use client";
// Inspector section for a Model block's built-in tools (web research and workspace files) and its
// step budget. Pure presentation: the caller passes the selected node and an updateNode callback.
import type { PipelineNode } from "../../lib/pipeline";
import { DEFAULT_AGENT_STEPS, LIMITS } from "../../lib/pipeline";
import { nodeTools, webWanted } from "../../lib/pipeline/research";
import { Field } from "./Field";
import { toolsPatch } from "./web-research-settings";
import s from "./studio.module.css";

export type ModelToolsFieldsProps = {
  node: PipelineNode;
  /** True when the workspace (or server) has a search provider configured for runs. */
  webConfigured: boolean;
  updateNode: (patch: Partial<PipelineNode>) => void;
};

export function ModelToolsFields({ node, webConfigured, updateNode }: ModelToolsFieldsProps) {
  const single = node.type === "agent" || node.modelMode === undefined || node.modelMode === "single";
  if (!single) return null;
  const agent = node.type === "agent";
  const active = nodeTools(node, webConfigured);
  const wantsWeb = webWanted(node.tools, active.files);
  const webHint = !webConfigured
    ? "No search provider is configured. Choose SearXNG or Brave Search in Settings to enable web research."
    : active.files
      ? "Off by default with workspace files: a page the model reads could tell it to read your files and send them elsewhere. Turn on only if you trust what it will read. Each call counts toward the run's limits."
      : "The model can call web_search and fetch_page on its own. Each call it makes counts toward the run's limits.";
  return (
    <fieldset className={s.settingsGroup} aria-label="Tools">
      <legend>Tools</legend>
      <Field label="Web research" hint={webHint}>
        <input type="checkbox" checked={wantsWeb} disabled={!webConfigured}
          onChange={(e) => updateNode(toolsPatch(node, "web", e.target.checked))} />
      </Field>
      <Field label="Workspace files" hint={agent ? "Agent blocks always have file tools." : "read_file, list_files, write_file and edit_file in the server's workspace folder."}>
        <input type="checkbox" checked={active.files} disabled={agent}
          onChange={(e) => updateNode(toolsPatch(node, "files", e.target.checked))} />
      </Field>
      {(active.web || active.files) && (
        <Field label="Max model calls in block" hint={`The step budget for the whole block (1-${LIMITS.agentMaxSteps}). The final answer is itself one call, so tool use gets at most one less. Exceeding it fails the run with an explicit error.`}>
          <input type="number" min={1} max={LIMITS.agentMaxSteps} value={node.maxSteps ?? DEFAULT_AGENT_STEPS}
            onChange={(e) => updateNode({ maxSteps: Math.max(1, Math.min(LIMITS.agentMaxSteps, Math.floor(Number(e.target.value)) || 1)) })} />
        </Field>
      )}
    </fieldset>
  );
}
