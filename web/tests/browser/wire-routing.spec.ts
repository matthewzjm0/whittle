import { expect, test } from "@playwright/test";
import { initialState } from "../../components/pipeline/studio-state";

/** Screen point at the middle of the wire, following the rendered curve and zoom. */
async function wireMidpoint(page: import("@playwright/test").Page, label: string) {
  return page.evaluate((wireLabel) => {
    const group = document.querySelector(`[aria-label="${wireLabel}"]`);
    const hit = group?.querySelectorAll("path")[2] as SVGPathElement | undefined;
    if (!hit) throw new Error(`Wire not found: ${wireLabel}`);
    const point = hit.getPointAtLength(hit.getTotalLength() / 2);
    const screen = new DOMPoint(point.x, point.y).matrixTransform(hit.getScreenCTM()!);
    return { x: screen.x, y: screen.y };
  }, label);
}

test("a selected wire can be bent by dragging its dot and straightened again", async ({ page }) => {
  const state = initialState();
  state.models = [{ id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 8192 }];
  const model = { id: "block", type: "model" as const, label: "Writer", x: 360, y: 160, modelId: "m", prompt: "Write" };
  state.graph = {
    nodes: [state.graph.nodes[0], model, state.graph.nodes[1]],
    edges: [
      { id: "a", from: "start", to: "block", port: "out" },
      { id: "b", from: "block", to: "output", port: "out" },
    ],
  };
  state.pipelines[0].graph = state.graph;
  await page.addInitScript((value) => { if (!localStorage.getItem("pipeline-studio.v1")) localStorage.setItem("pipeline-studio.v1", JSON.stringify(value)); }, state);
  await page.goto("/builder?tab=pipeline");
  await expect(page.getByRole("button", { name: /Select Writer/ })).toBeVisible();

  const start = await wireMidpoint(page, "Start out to Writer");
  await page.mouse.click(start.x, start.y);
  await expect(page.getByRole("status").first()).toContainText("Drag the dot");

  const dot = page.getByRole("button", { name: /Adjust connection route/ });
  await expect(dot).toBeVisible();
  const box = (await dot.boundingBox())!;
  const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(center.x, center.y - 150, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByRole("status").first()).toContainText("Wire adjusted");

  await page.getByRole("button", { name: "Save", exact: true }).click();
  const readCurve = () => page.evaluate(() => JSON.parse(localStorage.getItem("pipeline-studio.v1")!).graph.edges.find((edge: { id: string }) => edge.id === "a").curve);
  await expect.poll(readCurve).toBeTruthy();
  const bent = await readCurve();
  expect(bent.y).toBeLessThan(-100);

  await page.reload();
  const reloaded = await readCurve();
  expect(reloaded).toEqual(bent);

  // The stored offset must move the drawn curve, not just the data.
  const moved = await wireMidpoint(page, "Start out to Writer");
  expect(moved.y).toBeLessThan(start.y - 50);

  await page.mouse.click(moved.x, moved.y);
  await page.getByRole("button", { name: /Adjust connection route/ }).dblclick();
  await expect(page.getByRole("status").first()).toContainText("Wire straightened");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("pipeline-studio.v1")!).graph.edges.find((edge: { id: string }) => edge.id === "a").curve)).toBeUndefined();
});
