"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { FileExportError, VISIBLE_DOWNLOAD_FORMATS } from "./file-export/model";
import type { DownloadFormat } from "./file-export/model";
import s from "./output-exports.module.css";

export function OutputExports({ text, name, getSecrets, htmlArtifact }: { text: string; name: string; getSecrets: () => string[]; htmlArtifact?: string }) {
  const [format, setFormat] = useState<DownloadFormat | "auto">("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [instructions, setInstructions] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => {
    if (!preview) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setPreview(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview]);
  async function copyInstructions() {
    setError(""); setNotice("");
    try {
      const { FORMAT_FOR_EXPORT } = await import("./file-export/format-instructions");
      setInstructions(FORMAT_FOR_EXPORT);
      await navigator.clipboard.writeText(FORMAT_FOR_EXPORT);
      setNotice("Export instructions copied. Paste them into a model block.");
    } catch { setError("Clipboard unavailable. Select and copy the instructions below, or try again."); }
  }
  async function download() {
    setBusy(true); setError(""); setNotice("");
    try {
      const [{ createOutputArtifact, downloadArtifact }, { suggestOutputFormat }] = await Promise.all([
        import("./file-export/artifact"), import("./format-selection"),
      ]);
      const selectedFormat = format === "auto" ? suggestOutputFormat(text) : format;
      const artifact = await createOutputArtifact(text, selectedFormat, name, getSecrets());
      downloadArtifact(artifact.blob, artifact.filename);
      const replaces = selectedFormat === "pdf" && (await import("./export-document")).pdfReplacesCharacters(text);
      setNotice(replaces ? "Downloaded PDF. Unsupported characters were replaced; DOCX preserves Unicode." : `Downloaded ${selectedFormat.toUpperCase()}.`);
    } catch (caught) { setError(caught instanceof FileExportError ? caught.message : "Unable to create this file. Check its content and export limits, then try again."); }
    finally { setBusy(false); }
  }
  async function openPreview() {
    setError(""); setNotice("");
    try {
      const { extractHtmlDocument } = await import("./html-preview");
      const html = htmlArtifact ?? extractHtmlDocument(text);
      if (!html) { setError("No HTML found in this output. Ask for a single-file HTML game in a ```html code block, then run again."); return; }
      setPreview(html);
    } catch { setError("Unable to prepare the preview."); }
  }
  async function downloadHtml() {
    if (!htmlArtifact) return;
    setError(""); setNotice("");
    try {
      const { checkSecrets } = await import("./file-export/safety");
      checkSecrets([htmlArtifact], getSecrets());
      const url = URL.createObjectURL(new Blob([htmlArtifact], { type: "text/html;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url; link.download = "artifact.html"; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setNotice("Downloaded artifact.html.");
    } catch { setError("Download blocked: content may contain credentials."); }
  }
  // The tab wrapper keeps the game in a sandboxed opaque-origin frame so it cannot read this app's storage.
  function openInNewTab() {
    if (!preview) return;
    const attr = preview.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    const wrapper = `<!doctype html><meta charset="utf-8"><body style="margin:0"><iframe title="Whittle preview" sandbox="allow-scripts" style="border:0;width:100vw;height:100vh" srcdoc="${attr}"></iframe></body>`;
    const url = URL.createObjectURL(new Blob([wrapper], { type: "text/html" }));
    window.open(url, "_blank", "noopener,noreferrer");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return <div className={s.controls}>
    {htmlArtifact ? <>
      <button type="button" onClick={() => void openPreview()}>Preview HTML</button>
      <button type="button" onClick={() => void downloadHtml()}>Download HTML</button>
    </> : <>
      <label>Download as<select aria-label="Output file format" value={format} disabled={busy} onChange={(event) => setFormat(event.target.value as DownloadFormat | "auto")}><option value="auto">Auto detect</option>{VISIBLE_DOWNLOAD_FORMATS.map((value) => <option key={value} value={value}>{value === "md" ? "Markdown" : value.toUpperCase()}</option>)}</select></label>
      <button type="button" disabled={!text.trim() || busy} onClick={() => void download()}>{busy ? "Preparing..." : "Download"}</button>
      <button type="button" disabled={!text.trim()} onClick={() => void openPreview()}>Preview</button>
      <button type="button" disabled={busy} onClick={() => void copyInstructions()}>Format for export</button>
    </>}
    {instructions && <textarea aria-label="Format for export instructions" readOnly rows={4} value={instructions} />}
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {preview && createPortal(<div className={s.previewOverlay} role="dialog" aria-modal="true" aria-label="Playable preview" onClick={(event) => { if (event.target === event.currentTarget) setPreview(null); }}>
      <div className={s.previewDialog}>
        <div className={s.previewBar}><span className={s.previewName}>{name}</span><span className={s.previewHint}>sandboxed · scripts and network on</span>
          <span className={s.previewActions}><button type="button" onClick={openInNewTab}>Open in new tab</button><button type="button" onClick={() => setPreview(null)}>Close</button></span></div>
        <iframe className={s.previewFrame} title="Playable preview" sandbox="allow-scripts" srcDoc={preview} />
      </div>
    </div>, document.body)}
  </div>;
}
