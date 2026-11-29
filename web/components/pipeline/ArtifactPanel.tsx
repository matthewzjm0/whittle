"use client";

import { useMemo, useState } from "react";
import type { Artifact, ArtifactVersion } from "./studio-state";
import { checkSecrets } from "./file-export/safety";
import { hasLocalAssetReferences } from "./html-preview";
import s from "./artifact-panel.module.css";

/** Slugs an artifact title into a safe download filename stem. */
function fileNameOf(title: string, kind: Artifact["kind"]): string {
  const stem = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "artifact";
  return kind === "html" ? `${stem}.html` : `${stem}.txt`;
}

function formatWhen(at: number): string {
  const date = new Date(at);
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

export function ArtifactPanel({ artifacts, activeConversationId, onClose, onDelete, getSecrets }: {
  artifacts: Artifact[];
  activeConversationId: string | null;
  onClose: () => void;
  onDelete: (id: string) => void;
  getSecrets: () => string[];
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [requestedVersion, setRequestedVersion] = useState<number | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  const sorted = useMemo(() => [...artifacts].sort((a, b) => {
    const aActive = a.conversationId !== undefined && a.conversationId === activeConversationId ? 0 : 1;
    const bActive = b.conversationId !== undefined && b.conversationId === activeConversationId ? 0 : 1;
    return aActive - bActive || b.updatedAt - a.updatedAt;
  }), [artifacts, activeConversationId]);

  const selected = sorted.find((artifact) => artifact.id === selectedId) ?? sorted[0];
  const version: ArtifactVersion | undefined = selected?.versions.at(-1);
  const versionIndex = requestedVersion !== null && selected ? Math.min(Math.max(0, requestedVersion), selected.versions.length - 1) : null;
  const shown = versionIndex === null ? version : selected?.versions[versionIndex];

  function pick(id: string) {
    setSelectedId(id);
    setRequestedVersion(null);
    setConfirming(null);
    setNotice("");
  }

  // The tab wrapper keeps the artifact in a sandboxed opaque-origin frame so it cannot read this app's storage.
  function openInNewTab() {
    if (!selected || !shown) return;
    const attr = shown.text.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    const wrapper = `<!doctype html><meta charset="utf-8"><body style="margin:0"><iframe title="Whittle preview" sandbox="allow-scripts" style="border:0;width:100vw;height:100vh" srcdoc="${attr}"></iframe></body>`;
    const url = URL.createObjectURL(new Blob([wrapper], { type: "text/html" }));
    window.open(url, "_blank", "noopener,noreferrer");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  function download() {
    if (!selected || !shown) return;
    try { checkSecrets([shown.text], getSecrets()); }
    catch { setNotice("Download blocked: content may contain credentials."); return; }
    const type = selected.kind === "html" ? "text/html" : "text/plain";
    const url = URL.createObjectURL(new Blob([shown.text], { type }));
    const a = document.createElement("a");
    a.href = url;
    a.download = fileNameOf(selected.title, selected.kind);
    a.click();
    URL.revokeObjectURL(url);
    setNotice(`Downloaded ${a.download}.`);
  }

  async function copy() {
    if (!shown) return;
    try {
      await navigator.clipboard.writeText(shown.text);
      setNotice("Copied.");
    } catch { setNotice("Clipboard unavailable in this browser."); }
  }

  return <aside className={s.panel} aria-label="Artifacts">
    <div className={s.head}>
      <span className={s.title}>Artifacts</span>
      <span className={s.hint}>sandboxed &middot; scripts and network on</span>
      <button className={s.close} onClick={onClose} aria-label="Close artifacts panel">&times;</button>
    </div>
    {!sorted.length ? <p className={s.empty}>No artifacts yet. A reply that contains a full HTML document is captured here automatically as a versioned artifact.</p> : <>
      <div className={s.list} role="list">
        {sorted.map((artifact) => <button key={artifact.id} role="listitem" className={`${s.row} ${selected?.id === artifact.id ? s.rowActive : ""}`} onClick={() => pick(artifact.id)}>
          <strong title={artifact.title}>{artifact.title}</strong>
          <small>{artifact.kind === "html" ? "HTML" : "Text"} &middot; {artifact.versions.length} {artifact.versions.length === 1 ? "version" : "versions"} &middot; {formatWhen(artifact.updatedAt)}{artifact.conversationId === activeConversationId ? " &middot; this conversation" : ""}</small>
        </button>)}
      </div>
      {selected && shown && <>
        {selected.kind === "html" && hasLocalAssetReferences(shown.text) && <p role="status">This HTML references separate local CSS or JavaScript files that are not included in this preview. Ask for a single HTML file with CSS and JavaScript embedded.</p>}
        {selected.versions.length > 1 && <div className={s.versions} role="group" aria-label="Artifact versions">
          {selected.versions.map((item, index) => <button key={item.createdAt} className={`${s.versionChip} ${(versionIndex ?? selected.versions.length - 1) === index ? s.versionActive : ""}`} onClick={() => { setRequestedVersion(index); setConfirming(null); setNotice(""); }}>
            v{index + 1}{index === selected.versions.length - 1 ? " (latest)" : ""}
          </button>)}
        </div>}
        <div className={s.preview}>
          {selected.kind === "html" ? <iframe title={`Artifact preview: ${selected.title}`} sandbox="allow-scripts" srcDoc={shown.text} /> : <pre className={s.text}>{shown.text}</pre>}
        </div>
        <div className={s.actions}>
          <button type="button" className={s.actionButton} onClick={openInNewTab}>Open in new tab</button>
          <button type="button" className={s.actionButton} onClick={download}>Download</button>
          <button type="button" className={s.actionButton} onClick={() => void copy()}>Copy</button>
          {confirming === selected.id
            ? <button type="button" className={`${s.actionButton} ${s.danger}`} onClick={() => { onDelete(selected.id); setSelectedId(null); setRequestedVersion(null); setConfirming(null); setNotice(""); }} onBlur={() => setConfirming(null)}>Confirm delete</button>
            : <button type="button" className={s.actionButton} onClick={() => setConfirming(selected.id)}>Delete</button>}
        </div>
      </>}
    </>}
    {notice && <p className={s.notice} role="status">{notice}</p>}
  </aside>;
}
