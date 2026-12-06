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
  await page.getByText("Advanced", { exact: true }).click();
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

/**
 * Mocks a server that restarted mid-run: status polls report the run as interrupted and
 * resumable until a run-resume arrives, then running, then (after `finish()`) completed.
 */
async function mockRestartedServer(page: Page, options: { refuseResume?: string; pipelineId?: string } = {}) {
  const calls: Array<Record<string, unknown>> = [];
  let start: Record<string, unknown> | undefined;
  let resumed = false;
  let finished = false;
  await page.route("**/api/pipeline", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    calls.push(body);
    const run = () => ({ ...baseRun, id: (start?.runId as string) ?? runId, pipelineId: start?.pipelineId ?? options.pipelineId, conversationId: "c", maxOutputTokens: start?.maxOutputTokens ?? 1024 });
    if (body.mode === "run-start") { start = body; await route.fulfill({ json: { run: { ...run(), status: "running" } } }); return; }
    if (body.mode === "run-resume") {
      if (options.refuseResume) { await route.fulfill({ status: 409, json: { error: options.refuseResume } }); return; }
      resumed = true;
      await route.fulfill({ json: { run: { ...run(), status: "running", resumed: 1 } } });
      return;
    }
    if (body.mode === "run-list") {
      await route.fulfill({ json: { runs: [{ ...run(), status: resumed ? "running" : "interrupted", resumable: !resumed, inputPreview: "Resume me",
        error: "The server stopped while this run was in progress. Resume it to continue from the last completed block." }], running: resumed ? 1 : 0 } });
      return;
    }
    if (body.mode === "run-status") {
      const after = Number(body.after ?? 0);
      if (!resumed) {
        await route.fulfill({ json: { run: { ...run(), status: "interrupted", resumable: true, eventCount: 1,
          error: "The server stopped while this run was in progress. Resume it to continue from the last completed block." },
        events: after >= 1 ? [] : [{ type: "node-start", nodeId: "output", seq: 1, at: 1 }] } });
        return;
      }
      await route.fulfill({ json: finished
        ? { run: { ...run(), status: "completed", output: "Resumed result", eventCount: 3 }, events: after >= 3 ? [] : [
          { type: "node-start", nodeId: "output", seq: 2, at: 2 }, { type: "complete", output: "Resumed result", seq: 3, at: 3 }].filter((event) => event.seq > after) }
        : { run: { ...run(), status: "running", eventCount: 1 }, events: [] } });
      return;
    }
    await route.fulfill({ status: 400, json: { error: "unexpected" } });
  });
  return { calls, start: () => start, finish: () => { finished = true; }, restart: () => { resumed = false; } };
}

test("a run interrupted by a server restart is resumed automatically on reconnect with the same request", async ({ page }) => {
  await page.addInitScript(([storageKey, value]) => { if (!localStorage.getItem(storageKey as string)) localStorage.setItem(storageKey as string, JSON.stringify(value)); }, [key, pipelineState()] as const);
  const server = await mockRestartedServer(page);
  await page.goto("/builder?tab=chat");
  await page.getByRole("textbox", { name: "Message" }).fill("Resume me");
  await page.getByRole("button", { name: /^Send/ }).click();
  // Resumed while following live; then the page reloads and the server restarts once more.
  await expect.poll(() => server.calls.filter((call) => call.mode === "run-resume").length).toBe(1);
  server.restart();
  await page.reload();
  await expect(page.getByText(/Reconnected to the background run|Resuming from the last completed block/).first()).toBeVisible();
  await expect.poll(() => server.calls.filter((call) => call.mode === "run-resume").length).toBe(2);
  const { mode: startMode, ...started } = server.start()!;
  expect(startMode).toBe("run-start");
  for (const resume of server.calls.filter((call) => call.mode === "run-resume")) {
    const { mode, ...body } = resume;
    expect(mode).toBe("run-resume");
    // Rebuilt from the conversation exactly as the run was started, keys and all.
    expect(body).toEqual(started);
  }
  server.finish();
  await expect(page.getByText("Resumed result", { exact: true })).toBeVisible();
  await expect.poll(() => pendingRun(page)).toBeNull();
  expect(server.calls.filter((call) => call.mode === "run-start")).toHaveLength(1);
});

test("a resume the server refuses explains that the message can be retried", async ({ page }) => {
  await page.addInitScript(([storageKey, value]) => localStorage.setItem(storageKey as string, JSON.stringify(value)), [key, pipelineState()] as const);
  await mockRestartedServer(page, { refuseResume: "The pipeline, models, input or settings changed since this run started, so it cannot be resumed. Start it again instead." });
  await page.goto("/builder?tab=chat");
  await page.getByRole("textbox", { name: "Message" }).fill("Edited since");
  await page.getByRole("button", { name: /^Send/ }).click();
  await expect(page.getByText(/could not be resumed\. The pipeline, models, input or settings changed.*Retry the last message/).first()).toBeVisible();
  await expect.poll(() => pendingRun(page)).toBeNull();
});

test("the Runs tab marks interrupted runs resumable and resumes them into their conversation", async ({ page }) => {
  const state = pipelineState();
  state.conversations[0].messages = [{ id: "u1", role: "user", content: "Resume me", createdAt: 1 }];
  await page.addInitScript(([storageKey, value]) => localStorage.setItem(storageKey as string, JSON.stringify(value)), [key, state] as const);
  const server = await mockRestartedServer(page, { pipelineId: state.activePipelineId });
  await page.goto("/builder?tab=runs");
  const history = page.getByRole("region", { name: "Run history" });
  const run = history.getByRole("listitem").filter({ hasText: "Resume me" }).first();
  await expect(run).toContainText("Interrupted · resumable");
  await run.getByRole("button", { expanded: false }).click();
  await run.getByRole("button", { name: "Resume", exact: true }).click();
  await expect.poll(() => server.calls.find((call) => call.mode === "run-resume")).toBeTruthy();
  const resume = server.calls.find((call) => call.mode === "run-resume")!;
  expect(resume.runId).toBe(runId);
  expect(resume.conversationId).toBe("c");
  expect(resume.input).toContain("Resume me");
  expect((resume.models as Array<{ id: string }>)[0].id).toBe("m");
  server.finish();
  await expect(page.getByText("Resumed result", { exact: true })).toBeVisible();
});

test("Stop pressed while the run is still starting stops it once the server knows it, without a false error", async ({ page }) => {
  await page.addInitScript(([storageKey, value]) => localStorage.setItem(storageKey as string, JSON.stringify(value)), [key, pipelineState()] as const);
  const calls: Array<Record<string, unknown>> = [];
  let releaseStart: () => void = () => {};
  const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
  let stopped = false;
  await page.route("**/api/pipeline", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    calls.push(body);
    if (body.mode === "run-start") { await startGate; await route.fulfill({ json: { run: { ...baseRun, id: body.runId, status: "running" } } }); return; }
    // Before the start answers, the server does not know the run: a stop would fail.
    if (body.mode === "run-stop") { stopped = true; await route.fulfill({ json: { stopped: true } }); return; }
    if (body.mode === "run-status") {
      await route.fulfill({ json: stopped
        ? { run: { ...baseRun, status: "stopped", stoppedBy: "user", error: "Stopped by user.", eventCount: 1 }, events: Number(body.after ?? 0) >= 1 ? [] : [{ type: "error", error: "Request cancelled.", seq: 1, at: 1 }] }
        : { run: { ...baseRun, status: "running" }, events: [] } });
      return;
    }
    await route.fulfill({ status: 400, json: { error: "unexpected" } });
  });
  await page.goto("/builder?tab=chat");
  await page.getByRole("textbox", { name: "Message" }).fill("Long job");
  await page.getByRole("button", { name: /^Send/ }).click();
  await expect.poll(() => calls.some((call) => call.mode === "run-start")).toBe(true);
  await page.getByRole("button", { name: "Stop" }).click();
  await page.waitForTimeout(300);
  expect(calls.some((call) => call.mode === "run-stop"), "no stop before the start answered").toBe(false);
  releaseStart();
  await expect.poll(() => calls.some((call) => call.mode === "run-stop")).toBe(true);
  await expect(page.getByText("Response stopped. You can retry the last message.").first()).toBeVisible();
  await expect(page.getByText(/could not be stopped/)).toHaveCount(0);
});

test("a run the server accepted is still followed when the start reply is lost", async ({ page }) => {
  await page.addInitScript(([storageKey, value]) => localStorage.setItem(storageKey as string, JSON.stringify(value)), [key, pipelineState()] as const);
  let polls = 0;
  await page.route("**/api/pipeline", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    // The server accepted the run, but the connection dropped before the reply arrived.
    if (body.mode === "run-start") { await route.abort("connectionreset"); return; }
    if (body.mode === "run-status") {
      polls += 1;
      await route.fulfill({ json: polls < 3
        ? { run: { ...baseRun, status: "running" }, events: [] }
        : { run: { ...baseRun, status: "completed", output: "Recovered reply", eventCount: 1 }, events: Number(body.after ?? 0) >= 1 ? [] : [{ type: "complete", output: "Recovered reply", seq: 1, at: 1 }] } });
      return;
    }
    await route.fulfill({ status: 400, json: { error: "unexpected" } });
  });
  await page.goto("/builder?tab=chat");
  await page.getByRole("textbox", { name: "Message" }).fill("Plan the week");
  await page.getByRole("button", { name: /^Send/ }).click();
  await expect(page.getByText("Recovered reply", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => pendingRun(page)).toBeNull();
});
