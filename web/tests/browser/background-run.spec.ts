import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { initialState } from "../../components/pipeline/studio-state";

const key = "pipeline-studio.v1";
const runId = "11111111-2222-4333-8444-555555555555";
const baseRun = {
  id: runId, pipelineName: "Untitled pipeline", createdAt: 1000, updatedAt: 1000, inputPreview: "", budget: {},
  spend: { cost: 0, costKnown: true, modelCalls: 0, elapsedMs: 0 }, eventCount: 0, persisted: true,
};

function pipelineState() {
  const state = initialState();
  state.models = [{ id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 8192 }];
  state.pipelines[0].saved = true;
  state.conversations = [{ id: "c", title: "Fixture", modelId: "m", pipelineId: state.activePipelineId, system: "", historyLimit: 40, messages: [] }];
  state.activeConversationId = "c";
  return state;
}

/** Mocks the run API. `finish()` makes later status polls report completion. */
async function mockRuns(page: Page) {
  const calls: Array<Record<string, unknown>> = [];
  let finished = false;
  let stopped = false;
  await page.route("**/api/pipeline", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    calls.push(body);
    if (body.mode === "run-start") { await route.fulfill({ json: { run: { ...baseRun, id: body.runId ?? runId, status: "running" } } }); return; }
    if (body.mode === "run-stop") { stopped = true; await route.fulfill({ json: { stopped: true } }); return; }
    if (body.mode === "run-status") {
      if (stopped) {
        await route.fulfill({ json: { run: { ...baseRun, status: "stopped", stoppedBy: "user", error: "Stopped by user. No further pipeline steps ran.", eventCount: 1 },
          events: Number(body.after ?? 0) >= 1 ? [] : [{ type: "error", error: "Request cancelled.", seq: 1, at: 1 }] } });
        return;
      }
      await route.fulfill({ json: finished
        ? { run: { ...baseRun, status: "completed", output: "Overnight result", eventCount: 2 }, events: Number(body.after ?? 0) >= 2 ? [] : [
          { type: "node-start", nodeId: "output", seq: 1, at: 1 }, { type: "complete", output: "Overnight result", seq: 2, at: 2 }] }
        : { run: { ...baseRun, status: "running" }, events: [] } });
      return;
    }
    await route.fulfill({ status: 400, json: { error: "unexpected" } });
  });
  return { calls, finish: () => { finished = true; } };
}

const pendingRun = (page: Page) => page.evaluate((storageKey) => JSON.parse(localStorage.getItem(storageKey) ?? "{}").conversations?.[0]?.pendingRun ?? null, key);

test("a background run survives a reload and its reply arrives after reconnecting", async ({ page }) => {
  await page.addInitScript(([storageKey, value]) => { if (!localStorage.getItem(storageKey as string)) localStorage.setItem(storageKey as string, JSON.stringify(value)); }, [key, pipelineState()] as const);
  const runs = await mockRuns(page);
  await page.goto("/builder?tab=chat");
  await page.getByRole("textbox", { name: "Message" }).fill("Plan the week");
  await page.getByRole("button", { name: /^Send/ }).click();
  await expect(page.getByText(/in the background\. You can close this tab/).first()).toBeVisible();
  const startedId = () => runs.calls.find((call) => call.mode === "run-start")?.runId;
  await expect.poll(() => pendingRun(page)).toMatchObject({ pipelineName: "Untitled pipeline" });
  expect((await pendingRun(page)).runId).toBe(startedId());

  await page.reload();
  await expect(page.getByText(/Reconnected to the background run/).first()).toBeVisible();
  runs.finish();
  await expect(page.getByText("Overnight result", { exact: true })).toBeVisible();
  await expect.poll(() => pendingRun(page)).toBeNull();
  expect(runs.calls.filter((call) => call.mode === "run-start")).toHaveLength(1);
});

test("Stop stops the background run on the server", async ({ page }) => {
  await page.addInitScript(([storageKey, value]) => localStorage.setItem(storageKey as string, JSON.stringify(value)), [key, pipelineState()] as const);
  const runs = await mockRuns(page);
  await page.goto("/builder?tab=chat");
  await page.getByRole("textbox", { name: "Message" }).fill("Long job");
  await page.getByRole("button", { name: /^Send/ }).click();
  await expect(page.getByText(/You can close this tab/).first()).toBeVisible();
  await page.getByRole("button", { name: "Stop" }).click();
  const startedId = runs.calls.find((call) => call.mode === "run-start")?.runId;
  await expect.poll(() => runs.calls.some((call) => call.mode === "run-stop" && call.runId === startedId)).toBe(true);
  await expect(page.getByText("Response stopped. You can retry the last message.").first()).toBeVisible();
  await expect.poll(() => pendingRun(page)).toBeNull();
});

test("run limits from Settings are sent as a server-enforced budget", async ({ page }) => {
  await page.addInitScript(([storageKey, value]) => localStorage.setItem(storageKey as string, JSON.stringify(value)), [key, pipelineState()] as const);
  const runs = await mockRuns(page);
  await page.goto("/builder?tab=settings");
  await page.getByLabel("Run cost limit (USD)").fill("2.5");
  await page.getByLabel("Run model-call limit").fill("40");
  await page.getByLabel("Run time limit (minutes)").fill("90");
  await page.getByLabel("Completion webhook URL").fill("https://hooks.example.com/whittle");
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await page.getByRole("textbox", { name: "Message" }).fill("Budgeted");
  await page.getByRole("button", { name: /^Send/ }).click();
  await expect.poll(() => runs.calls.find((call) => call.mode === "run-start")).toBeTruthy();
  const start = runs.calls.find((call) => call.mode === "run-start")!;
  expect(start.budget).toEqual({ maxCostUsd: 2.5, maxModelCalls: 40, maxDurationMs: 90 * 60_000 });
  expect(start.webhookUrl).toBe("https://hooks.example.com/whittle");
  expect(start.conversationId).toBe("c");
  runs.finish();
  await expect(page.getByText("Overnight result", { exact: true })).toBeVisible();
});

test("a real background run on the server delivers the pipeline output", async ({ page }) => {
  // Start -> Output needs no model, so this exercises the real run manager end to end.
  await page.addInitScript(([storageKey, value]) => localStorage.setItem(storageKey as string, JSON.stringify(value)), [key, pipelineState()] as const);
  await page.goto("/builder?tab=chat");
  await page.getByRole("textbox", { name: "Message" }).fill("Echo through the server");
  await page.getByRole("button", { name: /^Send/ }).click();
  await expect(page.getByText(/Echo through the server/).nth(1)).toBeVisible();
  await expect(page.getByText("Response received.")).toBeVisible();
  await expect.poll(() => pendingRun(page)).toBeNull();
});

test("the Runs tab lists server run history with output, and runs can be deleted", async ({ page }) => {
  await page.addInitScript(([storageKey, value]) => localStorage.setItem(storageKey as string, JSON.stringify(value)), [key, pipelineState()] as const);
  await page.goto("/builder?tab=chat");
  await page.getByRole("textbox", { name: "Message" }).fill("History check message");
  await page.getByRole("button", { name: /^Send/ }).click();
  await expect(page.getByText("Response received.")).toBeVisible();

  await page.getByRole("button", { name: "Runs", exact: true }).click();
  const history = page.getByRole("region", { name: "Run history" });
  const run = history.getByRole("listitem").filter({ hasText: "History check message" }).first();
  await expect(run).toContainText("Completed");
  await expect(run).toContainText("Untitled pipeline");
  await run.getByRole("button", { expanded: false }).click();
  await expect(run.getByLabel("Run output")).toContainText("History check message");
  await expect(run.getByRole("button", { name: "Open conversation" })).toBeVisible();
  page.once("dialog", (dialog) => void dialog.accept());
  await run.getByRole("button", { name: "Delete" }).click();
  await expect(history.getByRole("listitem").filter({ hasText: "History check message" })).toHaveCount(0);
});
