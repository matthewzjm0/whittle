"use client";

import { RunHistory } from "./RunHistory";
import type { RunSummary as BackgroundRunSummary } from "./background-run";
import type { StudioState } from "./studio-state";
import s from "./studio.module.css";

type RunsViewProps = {
  state: StudioState;
  onOpenConversation: (id: string) => void;
  onResume: (run: BackgroundRunSummary) => void;
};

/** The Runs tab: server-side background run history. */
export function RunsView({ state, onOpenConversation, onResume }: RunsViewProps) {
  return <>
    <div className={s.pageToolbar}>
      <div><span className={s.eyebrow}>BACKGROUND RUNS</span><h1>Run history</h1></div>
    </div>
    <RunHistory hasConversation={(id) => state.conversations.some((c) => c.id === id)}
      onOpenConversation={onOpenConversation}
      canResume={(run) => !!run.conversationId && state.conversations.some((c) => c.id === run.conversationId) && state.pipelines.some((p) => p.id === run.pipelineId)}
      onResume={onResume} />
  </>;
}
