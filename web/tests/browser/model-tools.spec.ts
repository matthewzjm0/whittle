import { expect, test } from "@playwright/test";
import { initialState } from "../../components/pipeline/studio-state";

function stateWithModelBlock() {
  const state = initialState();
  state.models = [{ id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 8192 }];
  state.graph = {
    nodes: [
      { id: "s", type: "start", label: "Start", x: 80, y: 160 },
      { id: "writer", type: "model", modelId: "m", label: "Writer", x: 360, y: 160 },
      { id: "out", type: "output", label: "Output", x: 640, y: 160 },
    ],
    edges: [{ id: "a", from: "s", to: "writer", port: "out" }, { id: "b", from: "writer", to: "out", port: "out" }],
  };
  state.pipelines[0] = { ...state.pipelines[0], graph: state.graph, saved: true };
  return state;
}

test("web research is set up once in Settings and switched per Model block under Tools", async ({ page }) => {
  await page.addInitScript((value) => { if (!localStorage.getItem("pipeline-studio.v1")) localStorage.setItem("pipeline-studio.v1", JSON.stringify(value)); }, stateWithModelBlock());
  await page.goto("/builder?tab=pipeline");
  await expect(page.getByRole("button", { name: /^Agent/ })).toHaveCount(0);
  await page.getByRole("button", { name: /Select Writer/ }).click();
  const tools = page.getByRole("group", { name: "Tools" });
  await expect(tools.getByRole("checkbox", { name: "Web research" })).toBeDisabled();
  await expect(tools.getByText(/No search provider is configured/)).toBeVisible();

  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await page.getByText("Advanced", { exact: true }).click();
  const web = page.getByRole("group", { name: "Web research" });
  await web.getByRole("combobox", { name: "Search service" }).selectOption("searxng");
  await expect(web.getByRole("alert")).toContainText("Enter the SearXNG address");
  await web.getByRole("textbox", { name: "SearXNG address" }).fill("https://search.example.com");
  await expect(web.getByRole("alert")).toHaveCount(0);

  await page.getByRole("button", { name: "Pipelines", exact: true }).click();
  await page.getByRole("button", { name: /Select Writer/ }).click();
  const enabled = page.getByRole("group", { name: "Tools" });
  await expect(enabled.getByRole("checkbox", { name: "Web research" })).toBeEnabled();
  await expect(enabled.getByRole("checkbox", { name: "Web research" })).toBeChecked();
  await expect(enabled.getByRole("spinbutton", { name: "Max model calls in block" })).toBeVisible();
  await enabled.getByRole("checkbox", { name: "Web research" }).uncheck();
  await expect(enabled.getByRole("spinbutton", { name: "Max model calls in block" })).toHaveCount(0);

  await page.reload();
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await page.getByText("Advanced", { exact: true }).click();
  await expect(page.getByRole("group", { name: "Web research" }).getByRole("textbox", { name: "SearXNG address" })).toHaveValue("https://search.example.com");
  // Off is a real choice (it overrides a server default) and survives a reload; Server default is no choice at all.
  const service = page.getByRole("group", { name: "Web research" }).getByRole("combobox", { name: "Search service" });
  await service.selectOption("none");
  await page.reload();
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await page.getByText("Advanced", { exact: true }).click();
  await expect(page.getByRole("group", { name: "Web research" }).getByRole("combobox", { name: "Search service" })).toHaveValue("none");
  await page.getByRole("group", { name: "Web research" }).getByRole("combobox", { name: "Search service" }).selectOption("default");
  await expect.poll(() => page.evaluate(() => "webResearch" in JSON.parse(localStorage.getItem("pipeline-studio.v1") ?? "{}"))).toBe(false);
});
