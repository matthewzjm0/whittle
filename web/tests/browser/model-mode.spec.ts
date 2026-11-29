import { expect, test } from "@playwright/test";
import { initialState } from "../../components/pipeline/studio-state";

test("model mode switches preserve wiring, instructions and existing variables", async ({ page }) => {
  const state = initialState();
  state.models = [{ id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 8192 }];
  const model = { id: "block", type: "model" as const, label: "Writer", x: 360, y: 160, modelId: "m", prompt: "Write a story", outputVariables: ["draft"], readVariables: ["notes"] };
  state.graph = { nodes: [state.graph.nodes[0], model, state.graph.nodes[1]], edges: [
    { id: "a", from: "start", to: "block", port: "out" }, { id: "b", from: "block", to: "output", port: "out" },
  ] };
  state.pipelines[0].graph = state.graph;
  await page.addInitScript((value) => { if (!localStorage.getItem("pipeline-studio.v1")) localStorage.setItem("pipeline-studio.v1", JSON.stringify(value)); }, state);
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("button", { name: /Select Writer/ }).click();
  const inspector = page.getByRole("complementary", { name: "Block inspector" });
  await expect(inspector.getByLabel("Mode", { exact: true })).toHaveValue("single");
  await expect(inspector.getByText("Save output as variables")).toHaveCount(0);
  await expect(inspector.getByText("Variables used (notes)")).toHaveCount(0);
  await inspector.getByLabel("Mode", { exact: true }).selectOption("orchestrator");
  await expect(inspector.getByLabel("Instructions")).toHaveValue("Write a story");
  await expect(inspector.getByText(/Connected workers: 0/)).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("pipeline-studio.v1")!).graph.nodes.find((n: { id: string }) => n.id === "block").modelMode)).toBe("orchestrator");
  await page.reload();
  await page.getByRole("button", { name: /Select Writer/ }).click();
  await expect(inspector.getByLabel("Mode", { exact: true })).toHaveValue("orchestrator");
  await inspector.getByLabel("Mode", { exact: true }).selectOption("single");
  await expect(inspector.getByLabel("Model", { exact: true })).toHaveValue("m");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("pipeline-studio.v1")!).graph.nodes.find((n: { id: string }) => n.id === "block").modelMode)).toBe("single");
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("pipeline-studio.v1")!).graph);
  expect(saved.edges).toHaveLength(2);
  expect(saved.nodes.find((n: { id: string }) => n.id === "block")).toMatchObject({ prompt: "Write a story", outputVariables: ["draft"], readVariables: ["notes"] });
});

test("legacy Team blocks remain identifiable and can be converted", async ({ page }) => {
  const state = initialState();
  state.models = [{ id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 8192 }];
  state.graph.nodes.push({ id: "old", type: "delegated", label: "Old team", x: 360, y: 160, modelId: "m", workerModelIds: ["m"], maxWorkers: 3 });
  state.pipelines[0].graph = state.graph;
  await page.addInitScript((value) => localStorage.setItem("pipeline-studio.v1", JSON.stringify(value)), state);
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("button", { name: /Select Old team/ }).click();
  const inspector = page.getByRole("complementary", { name: "Block inspector" });
  await expect(inspector.getByLabel("Mode", { exact: true })).toHaveValue("legacy");
  await expect(inspector.getByLabel("Worker cap")).toHaveValue("3");
  await expect(page.getByRole("button", { name: "Team", exact: true })).toHaveCount(0);
  page.once("dialog", (dialog) => dialog.accept());
  await inspector.getByLabel("Mode", { exact: true }).selectOption("orchestrator");
  await expect(inspector.getByLabel("Mode", { exact: true })).toHaveValue("orchestrator");
});
