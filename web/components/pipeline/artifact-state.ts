// Artifact storage rules. Artifacts are versioned documents (single-file HTML first) captured
// from chat replies. Caps keep localStorage bounded: the newest versions win, the oldest
// versions and artifacts are dropped whole, and text is never truncated mid-version.
import { LIMITS } from "../../lib/pipeline";
import type { Artifact, ArtifactKind, ArtifactVersion } from "./studio-state";

export const ARTIFACT_LIMITS = {
  artifacts: 20,
  versionsPerArtifact: 5,
  versionChars: LIMITS.textChars,
  artifactChars: 256_000,
  totalChars: 1_000_000,
} as const;

export type ArtifactSource = { title: string; text: string; kind: ArtifactKind; conversationId?: string };

export function artifactChars(artifacts: readonly Artifact[]): number {
  return artifacts.reduce((sum, artifact) => sum + artifact.versions.reduce((size, version) => size + version.text.length, 0), 0);
}

/** The artifact an update merges into: newest match on conversation + kind, or on title for detached artifacts. */
function findHome(artifacts: readonly Artifact[], source: ArtifactSource): Artifact | undefined {
  const matches = artifacts.filter((artifact) => artifact.kind === source.kind
    && (source.conversationId === undefined
      ? artifact.conversationId === undefined && artifact.title === source.title
      : artifact.conversationId === source.conversationId));
  return matches.at(-1);
}

/** Saves text as a new version, creating the artifact on first sight; an identical newest version is not duplicated. */
export function saveArtifact(artifacts: readonly Artifact[], source: ArtifactSource): { artifacts: Artifact[]; artifact?: Artifact; created: boolean } {
  const text = source.text.slice(0, ARTIFACT_LIMITS.versionChars);
  if (!text.trim()) return { artifacts: [...artifacts], created: false };
  const existing = findHome(artifacts, source);
  if (existing && existing.versions.at(-1)?.text === text) return { artifacts: [...artifacts], artifact: existing, created: false };
  const version: ArtifactVersion = { text, createdAt: Date.now() };
  const saved: Artifact = existing
    ? { ...existing, title: source.title.trim() ? source.title.slice(0, 200) : existing.title, versions: [...existing.versions, version].slice(-ARTIFACT_LIMITS.versionsPerArtifact), updatedAt: version.createdAt }
    : {
        id: crypto.randomUUID(),
        title: source.title.slice(0, 200) || "Untitled artifact",
        kind: source.kind,
        ...(source.conversationId === undefined ? {} : { conversationId: source.conversationId }),
        versions: [version],
        updatedAt: version.createdAt,
      };
  const next = existing ? artifacts.map((artifact) => artifact.id === existing.id ? saved : artifact) : [...artifacts, saved];
  return { artifacts: clipArtifacts(next), artifact: saved, created: !existing };
}

/** Enforces every storage cap; drops the oldest versions inside an artifact and the oldest artifacts first. */
export function clipArtifacts(artifacts: readonly Artifact[]): Artifact[] {
  const bounded = artifacts.slice(-ARTIFACT_LIMITS.artifacts).map((artifact) => {
    let versions = artifact.versions.slice(-ARTIFACT_LIMITS.versionsPerArtifact);
    let size = versions.reduce((sum, version) => sum + version.text.length, 0);
    while (size > ARTIFACT_LIMITS.artifactChars && versions.length > 1) {
      size -= versions[0]!.text.length;
      versions = versions.slice(1);
    }
    return { ...artifact, versions };
  });
  let clipped = bounded;
  while (artifactChars(clipped) > ARTIFACT_LIMITS.totalChars && clipped.length > 1) clipped = clipped.slice(1);
  return clipped;
}
