import { expect, test } from "@playwright/test";
import { initialState } from "../../components/pipeline/studio-state";

for (const pipeline of [false, true]) {
  test(`${pipeline ? "pipeline" : "direct"} chat sends fitted history and shows a notice`, async ({ page }) => {
    const state = initialState();
    state.models = [{ id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 1024 }];
    state.pipelines[0].saved = true;
    state.conversations = [{ id: "c", title: "Fixture", modelId: "m", pipelineId: pipeline ? state.activePipelineId : null, system: "", historyLimit: 40, messages: [
      { id: "1", role: "user", content: "x".repeat(pipeline ? 530_000 : 10_000), createdAt: 0 },
      { id: "2", role: "assistant", content: "recent reply", createdAt: 0 },
    ] }];
    state.activeConversationId = "c";
    await page.addInitScript((value) => localStorage.setItem("pipeline-studio.v1", JSON.stringify(value)), state);
    let request: Record<string, unknown> | undefined;
    const runId = "11111111-2222-4333-8444-555555555555";
    const run = { id: runId, pipelineName: "Untitled pipeline", createdAt: 1, updatedAt: 1, inputPreview: "", budget: {}, spend: { cost: 0, costKnown: true, modelCalls: 0, elapsedMs: 0 }, eventCount: 1, persisted: false };
    await page.route("**/api/pipeline", async (route) => {
      const body = route.request().postDataJSON();
      if (!pipeline) { request = body; await route.fulfill({ json: { text: "Done" } }); return; }
      // Pipeline chats run in the background by default: start the run, then poll its status.
      if (body.mode === "run-start") { request = body; await route.fulfill({ json: { run: { ...run, status: "running" } } }); return; }
      await route.fulfill({ json: { run: { ...run, status: "completed", output: "Done" }, events: [{ type: "complete", output: "Done", seq: 1, at: 1 }] } });
    });
    await page.goto("/builder?tab=chat");
    await page.getByRole("textbox", { name: "Message" }).fill("latest question");
    await expect(page.getByText(/1 older message is excluded from the next request/)).toBeVisible();
    await page.getByRole("button", { name: /^Send/ }).click();
    await expect(page.getByText("Done", { exact: true })).toBeVisible();
    expect(JSON.stringify(request)).toContain("latest question");
    expect(JSON.stringify(request)).toContain("recent reply");
    expect(JSON.stringify(request)).not.toContain("x".repeat(1000));
  });
}
