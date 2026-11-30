import { expect, test } from "@playwright/test";
import { initialState } from "../../components/pipeline/studio-state";

test("worker assignment is visible while the worker is still running", async ({ page }) => {
  const state = initialState();
  state.models = [{ id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 8192 }];
  state.graph = {
    nodes: [
      { id: "s", type: "start", label: "Start", x: 80, y: 160 },
      { id: "leader", type: "model", modelMode: "orchestrator", modelId: "m", label: "Leader", x: 360, y: 160 },
      { id: "worker", type: "model", modelMode: "worker", modelId: "m", label: "Research worker", x: 640, y: 160 },
      { id: "out", type: "output", label: "Output", x: 920, y: 160 },
    ],
    edges: [
      { id: "a", from: "s", to: "leader", port: "out" }, { id: "b", from: "leader", to: "worker", port: "out" },
      { id: "c", from: "worker", to: "out", port: "out" },
    ],
  };
  state.pipelines[0] = { ...state.pipelines[0], graph: state.graph, saved: true };
  state.conversations = [{ id: "c", title: "Fixture", modelId: "m", pipelineId: state.activePipelineId, system: "", historyLimit: 40, messages: [] }];
  state.activeConversationId = "c";
  // This test covers the live streaming path; background runs have their own spec.
  state.runSettings = { background: false, notifyBrowser: false };
  await page.addInitScript((value) => {
    localStorage.setItem("pipeline-studio.v1", JSON.stringify(value));
    const originalFetch = window.fetch;
    window.fetch = (async (input, init) => {
      if (typeof input !== "string" || input !== "/api/pipeline") return originalFetch(input, init);
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (event: object) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          send({ type: "node-start", nodeId: "leader" });
          send({ type: "node-complete", nodeId: "leader", output: "plan" });
          send({ type: "worker-input", nodeId: "worker", assignment: "Research the first topic", messages: [
            { role: "system", content: "Worker system instruction" },
            { role: "user", content: '{"task":"Research the first topic","originalInput":"Private objective"}' },
          ] });
          send({ type: "node-start", nodeId: "worker" });
          (window as unknown as { finishWorker: () => void }).finishWorker = () => {
            send({ type: "node-complete", nodeId: "worker", output: "Worker result" });
            send({ type: "complete", output: "Worker result" });
            controller.close();
          };
        },
      });
      return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
    }) as typeof fetch;
  }, state);
  await page.goto("/builder?tab=chat");
  await page.getByRole("textbox", { name: "Message" }).fill("Private objective");
  await page.getByRole("button", { name: /^Send/ }).click();
  await page.getByRole("button", { name: "Pipelines", exact: true }).click();
  await page.getByRole("button", { name: /Select Research worker/ }).click();
  const input = page.getByRole("region", { name: "Worker input" });
  await expect(input).toContainText("Research the first topic");
  await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(page.getByText("Worker result", { exact: true })).toHaveCount(0);
  await input.getByText("Full request prepared for worker").click();
  await expect(input).toContainText("Worker system instruction");
  await expect(input).toContainText("Private objective");
  await page.evaluate(() => (window as unknown as { finishWorker: () => void }).finishWorker());
  await expect(input).toContainText("Research the first topic");
  await expect(page.getByText("Worker result", { exact: true }).first()).toBeVisible();
});
