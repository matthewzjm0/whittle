// Artifact storage coverage: version merging and caps, detached matching, clip rules, and
// workspace persistence (serialize clips; restore validates strictly and tolerates old saves).
import assert from "node:assert/strict";
import { ARTIFACT_LIMITS, artifactChars, clipArtifacts, saveArtifact } from "../components/pipeline/artifact-state";
import { initialState, restoreState, serializeState } from "../components/pipeline/studio-state";
import type { Artifact } from "../components/pipeline/studio-state";
import { LIMITS } from "../lib/pipeline";

export function registerArtifactTests(test: (name: string, run: () => void | Promise<void>) => void): void {
  test("artifacts merge versions per conversation, refresh their title, and skip identical newest text", () => {
    const first = saveArtifact([], { conversationId: "c1", kind: "html", text: "<!doctype html><title>Game</title>", title: "Game" });
    assert.equal(first.created, true);
    assert.equal(first.artifacts.length, 1);
    const second = saveArtifact(first.artifacts, { conversationId: "c1", kind: "html", text: "<!doctype html><title>Game 2</title>", title: "Renamed" });
    assert.equal(second.created, false);
    assert.equal(second.artifact!.versions.length, 2);
    assert.equal(second.artifact!.title, "Renamed");
    const same = saveArtifact(second.artifacts, { conversationId: "c1", kind: "html", text: "<!doctype html><title>Game 2</title>", title: "Renamed" });
    assert.equal(same.created, false);
    assert.equal(same.artifact!.versions.length, 2);
  });

  test("detached artifacts match by title; conversation artifacts never cross-match", () => {
    const a = saveArtifact([], { kind: "text", title: "Notes", text: "one" });
    const b = saveArtifact(a.artifacts, { kind: "text", title: "Notes", text: "two" });
    assert.equal(b.created, false);
    assert.equal(b.artifacts.length, 1);
    assert.equal(b.artifacts[0].versions.length, 2);
    const c = saveArtifact(b.artifacts, { kind: "text", title: "Other", text: "three" });
    assert.equal(c.created, true);
    assert.equal(c.artifacts.length, 2);
    const d = saveArtifact(c.artifacts, { kind: "text", title: "Notes", text: "four", conversationId: "c9" });
    assert.equal(d.created, true);
    assert.equal(d.artifacts.length, 3);
  });

  test("artifact versions cap at five with the oldest dropped whole", () => {
    let artifacts: Artifact[] = [];
    for (let index = 1; index <= 7; index++) {
      artifacts = saveArtifact(artifacts, { conversationId: "cap", kind: "text", text: `version ${index}`, title: "Capped" }).artifacts;
    }
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].versions.length, ARTIFACT_LIMITS.versionsPerArtifact);
    assert.equal(artifacts[0].versions[0].text, "version 3");
    assert.equal(artifacts[0].versions.at(-1)!.text, "version 7");
  });

  test("artifact text is capped at the per-version character limit", () => {
    const result = saveArtifact([], { kind: "text", title: "Long", text: "y".repeat(LIMITS.textChars + 500) });
    assert.equal(result.artifact!.versions[0].text.length, ARTIFACT_LIMITS.versionChars);
  });

  test("oversized per-artifact storage drops whole oldest versions, never truncates mid-version", () => {
    const big = "x".repeat(130_000);
    const result = saveArtifact([], { conversationId: "big", kind: "text", text: big, title: "Big" });
    assert.equal(result.artifact!.versions.length, 1);
    const second = saveArtifact(result.artifacts, { conversationId: "big", kind: "text", text: big, title: "Big" });
    assert.equal(second.artifact!.versions.length, 1);
    assert.equal(second.artifact!.versions[0].text.length, big.length);
  });

  test("clip enforces the artifact count and the total storage cap", () => {
    let artifacts: Artifact[] = [];
    for (let index = 0; index < 25; index++) {
      artifacts = saveArtifact(artifacts, { conversationId: `conv-${index}`, kind: "text", text: `artifact ${index} content`, title: `A${index}` }).artifacts;
    }
    assert.equal(artifacts.length, ARTIFACT_LIMITS.artifacts);
    assert.equal(artifacts[0].title, "A5");
    assert.equal(artifacts.at(-1)!.title, "A24");
    const huge = clipArtifacts([
      { ...artifacts[0], versions: [{ text: "z".repeat(600_000), createdAt: 1 }] },
      { ...artifacts[1], versions: [{ text: "z".repeat(600_000), createdAt: 2 }] },
    ]);
    assert.equal(huge.length, 1);
    assert.ok(artifactChars(huge) <= ARTIFACT_LIMITS.totalChars);
  });

  test("workspace save clips artifacts; restore round-trips them, tolerates old saves, and rejects malformed ones", () => {
    const good: Artifact = {
      id: "a1", title: "Saved", kind: "html", conversationId: "c1", updatedAt: 2,
      versions: [{ text: "<!doctype html><p>hi</p>", createdAt: 1 }, { text: "<!doctype html><p>hi v2</p>", createdAt: 2 }],
    };
    const restored = restoreState(serializeState({ ...initialState(), artifacts: [good] }));
    assert.deepEqual(restored.artifacts, [good]);
    assert.equal(restoreState(serializeState(initialState())).artifacts.length, 0);
    const raw = JSON.parse(serializeState(initialState())) as Record<string, unknown>;
    for (const broken of [[{ ...good, versions: [] }], [{ ...good, kind: "pdf" }], [{ ...good, versions: [{ text: 5, createdAt: 1 }] }], "artifact"]) {
      assert.throws(() => restoreState(JSON.stringify({ ...raw, artifacts: broken })), /Invalid saved artifacts\./);
    }
  });
}
