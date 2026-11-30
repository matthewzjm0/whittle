"use client";

import type { Dispatch, RefObject, SetStateAction } from "react";
import { formatEstimate, LIMITS } from "@/lib/pipeline";
import type { estimateRunCost, StudioModel } from "@/lib/pipeline";
import { ArtifactPanel } from "./ArtifactPanel";
import { ChatMessageList } from "./ChatMessageList";
import { MathText } from "./math-text";
import { workspaceSecrets } from "./studio-helpers";
import type { ChatAttachment } from "./studio-helpers";
import type { Conversation, SavedPipeline, StudioState } from "./studio-state";
import s from "./studio.module.css";

type ChatViewProps = {
  state: StudioState;
  conversation?: Conversation;
  busy: "chat" | null;
  ready: boolean;
  status: string;
  setStatus: (status: string) => void;
  onChange: (patch: Partial<Conversation>) => void;
  usesPipeline: boolean;
  pipeline?: SavedPipeline;
  pipelineUnsaved: boolean;
  savedPipelines: SavedPipeline[];
  model?: StudioModel;
  artifactPanelOpen: boolean;
  setArtifactPanelOpen: Dispatch<SetStateAction<boolean>>;
  onDeleteArtifact: (id: string) => void;
  onCreateConversation: () => void;
  onAddModel: () => void;
  onSend: (retry: boolean) => void;
  onStop: () => void;
  attachments: ChatAttachment[];
  extractingFile: boolean;
  onAttachFile: (file?: File) => void;
  onRemoveAttachment: (index: number) => void;
  draft: string;
  onDraftChange: (text: string) => void;
  showMath: boolean;
  setShowMath: Dispatch<SetStateAction<boolean>>;
  onInsertMath: (before: string, after?: string, fallback?: string) => void;
  onOpenContext: () => void;
  contextTokens: number;
  contextWindow?: number;
  /** Older messages left out of the next request. */
  excluded: number;
  estimate?: ReturnType<typeof estimateRunCost>;
  endRef: RefObject<HTMLDivElement | null>;
  draftRef: RefObject<HTMLTextAreaElement | null>;
  attachmentRef: RefObject<HTMLInputElement | null>;
};

/** The Chat tab: execution choice, message log, composer and the artifact panel. */
export function ChatView({ state, conversation, busy, ready, status, setStatus, onChange, usesPipeline, pipeline, pipelineUnsaved, savedPipelines, model, artifactPanelOpen, setArtifactPanelOpen, onDeleteArtifact,
  onCreateConversation, onAddModel, onSend, onStop, attachments, extractingFile, onAttachFile, onRemoveAttachment, draft, onDraftChange, showMath, setShowMath, onInsertMath, onOpenContext,
  contextTokens, contextWindow, excluded, estimate, endRef, draftRef, attachmentRef }: ChatViewProps) {
  return <>
    <div className={s.pageToolbar}>
      <div><span className={s.eyebrow}>PROMPTING WORKSPACE</span><h1>{conversation?.title || "Your next conversation"}</h1></div>
      <div className={s.chatExecution}>
        <label><span>Run with</span><select aria-label="Chat execution" disabled={!!busy || !conversation} value={conversation?.pipelineId ?? ""} onChange={(e) => onChange({ pipelineId: e.target.value || null })} className={s.modelSelect}>
          <option value="">Direct model</option>{pipelineUnsaved && <option value={pipeline!.id} disabled>{pipeline!.name || "Untitled pipeline"} (unsaved)</option>}{savedPipelines.length > 0 && <optgroup label="Saved pipelines">{savedPipelines.map((pipeline) => <option key={pipeline.id} value={pipeline.id}>{pipeline.name || "Untitled pipeline"}</option>)}</optgroup>}
        </select></label>
        {!usesPipeline && <label><span>Model</span><select aria-label="Chat model" disabled={!!busy || !conversation} value={conversation?.modelId ?? ""} onChange={(e) => onChange({ modelId: e.target.value })} className={s.modelSelect}>
          <option value="">Choose a model</option>{state.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select></label>}
        <button className={s.ghostButton} onClick={() => setArtifactPanelOpen((open) => !open)}>Artifacts ({state.artifacts.length})</button>
      </div>
    </div>
    <div className={s.chatDock}>
    <div className={s.chatColumn}>
    <div className={s.chatScroll}>
      {!conversation || conversation.messages.length === 0 ? <div className={s.chatWelcome}>
        <span className={s.welcomeMark}>_</span><span className={s.eyebrow}>A LITTLE ROOM TO THINK</span><h2>Start with a question.<br /><span>Keep the context.</span></h2>
        <p>Choose a saved pipeline or a single model. Each conversation keeps its own history, instructions, and execution choice.</p>
        {!conversation ? <button className={s.primaryButton} onClick={onCreateConversation} disabled={!!busy || !ready}>+ New conversation</button> : state.models.length === 0 ? <button className={s.primaryButton} onClick={onAddModel}>+ Add your first model</button> : <p className={s.welcomeHint}>Choose how to run this conversation above, then type below.</p>}
      </div> : <ChatMessageList
        messages={conversation.messages}
        onCopy={(content) => { void navigator.clipboard.writeText(content).then(() => setStatus("Message copied.")).catch(() => setStatus("Clipboard unavailable in this browser.")); }}
        getSecrets={() => workspaceSecrets(state)}
      />}
      {busy === "chat" && <div className={s.thinking} role="status"><span />{status}</div>}
      <div ref={endRef} />
    </div>
    <div className={s.composerArea}>
      {pipelineUnsaved && <p role="status">This pipeline has unsaved changes. Save it in the Pipeline editor before sending or retrying, or select another execution option.</p>}
      {conversation?.messages.at(-1)?.role === "user" && !busy && <button className={s.retryButton} disabled={pipelineUnsaved} onClick={() => onSend(true)}>Retry last message</button>}
      <form className={s.composer} onSubmit={(e) => { e.preventDefault(); onSend(false); }}>
        {attachments.length > 0 && <div className={s.attachmentRow} role="list">{attachments.map((file, index) => <span key={`${file.name}:${index}`} className={s.attachmentChip} role="listitem" aria-label={file.name}><span className={s.attachmentName} title={`${file.text.length.toLocaleString()} characters of extracted text`}>{file.name}</span><button type="button" aria-label={`Remove ${file.name}`} disabled={!!busy || extractingFile} onClick={() => onRemoveAttachment(index)}>&times;</button></span>)}</div>}
        <textarea ref={draftRef} aria-label="Message" placeholder={conversation ? usesPipeline ? "Message your pipeline..." : "Message your model..." : state.models.length ? "Type to start a new conversation..." : "Add a model, then type to start chatting"} value={draft} disabled={!ready || !!busy || extractingFile} maxLength={LIMITS.inputChars} onChange={(e) => onDraftChange(e.target.value)} rows={3} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); onSend(false); } }} />
        <input ref={attachmentRef} type="file" accept=".pdf,.docx,.txt,.md,.csv" aria-label="Choose file for chat" hidden onChange={(event) => onAttachFile(event.target.files?.[0])} />
        <button type="button" className={s.ghostButton} disabled={!conversation || !!busy || extractingFile} onClick={() => attachmentRef.current?.click()}>{extractingFile ? "Reading file..." : "Attach file"}</button>
        <button type="button" className={s.ghostButton} disabled={!conversation || !!busy || extractingFile} aria-expanded={showMath} onClick={() => setShowMath((open) => !open)}>Math</button>
        {showMath && <div className={s.mathTools} aria-label="Math input tools">
          <div className={s.mathButtons}>
            {["±", "×", "÷", "≤", "≥", "≠", "∞", "π", "θ", "∑", "∫", "√"].map((symbol) => <button type="button" key={symbol} aria-label={`Insert ${symbol}`} disabled={!conversation || !!busy || extractingFile} onClick={() => onInsertMath(symbol)}>{symbol}</button>)}
            <button type="button" disabled={!conversation || !!busy || extractingFile} onClick={() => onInsertMath("\\(", "\\)", "x^2")}>Inline formula</button>
            <button type="button" disabled={!conversation || !!busy || extractingFile} onClick={() => onInsertMath("\\[", "\\]", "\\frac{a}{b}")}>Display formula</button>
          </div>
          <small>Type Unicode symbols or LaTeX using \( ... \), \[ ... \], $...$ or $$...$$. Select text before inserting a formula to wrap it.</small>
          {draft && <div className={s.mathPreview}><strong>Preview</strong><div className={s.messageText}><MathText text={draft} /></div></div>}
        </div>}
        <div className={s.composerBottom}><span>{usesPipeline ? pipeline?.name || "Pipeline unavailable" : model?.name || "No model selected"}</span>{busy === "chat" ? <button type="button" className={s.stopButton} onClick={onStop}>Stop</button> : <button className={s.sendButton} disabled={!!busy || extractingFile || (!draft.trim() && !attachments.length) || !conversation || (usesPipeline ? !pipeline || pipelineUnsaved : !model)}>Send &uarr;</button>}</div>
      </form>
      <div className={s.composerNote}><button onClick={onOpenContext}>Context: ~{contextTokens.toLocaleString()} tokens{contextWindow ? ` / ${contextWindow.toLocaleString()}` : ""}</button><span>Enter to send &middot; Shift+Enter for a new line</span></div>
      {!!excluded && <p role="status">{excluded} older {excluded === 1 ? "message is" : "messages are"} excluded from the next request to fit the selected history and context limits. They remain in the chat log.</p>}
      {estimate && <p className={s.composerEstimate} aria-label="Estimated run cost">Rough run estimate: {formatEstimate(estimate)} &middot; {estimate.calls} {estimate.calls === 1 ? "model call" : "model calls"} &middot; {estimate.inputTokens.toLocaleString()} in / {estimate.outputTokens.toLocaleString()} out</p>}
    </div>
    </div>
    {artifactPanelOpen && <ArtifactPanel key={state.artifacts.map((artifact) => `${artifact.id}:${artifact.updatedAt}:${artifact.versions.length}`).join("|")} artifacts={state.artifacts} activeConversationId={state.activeConversationId} onClose={() => setArtifactPanelOpen(false)} onDelete={onDeleteArtifact} getSecrets={() => workspaceSecrets(state)} />}
    </div>
  </>;
}
