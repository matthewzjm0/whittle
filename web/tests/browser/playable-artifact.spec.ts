import { expect, test } from "@playwright/test";
import { initialState } from "../../components/pipeline/studio-state";

async function configure(page: import("@playwright/test").Page, html: string) {
  const state = initialState();
  state.models = [{ id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 8192 }];
  state.conversations = [{ id: "c", title: "Fixture", modelId: "m", pipelineId: null, system: "", historyLimit: 40, messages: [] }];
  state.activeConversationId = "c";
  await page.addInitScript((value) => localStorage.setItem("pipeline-studio.v1", JSON.stringify(value)), state);
  await page.route("**/api/pipeline", (route) => route.fulfill({ json: { text: `\`\`\`html\n${html}\n\`\`\`` } }));
  await page.goto("/builder?tab=chat");
  await page.getByRole("textbox", { name: "Message" }).fill("Build a game");
  await page.getByRole("button", { name: /^Send/ }).click();
  await expect(page.getByRole("complementary", { name: "Artifacts" })).toBeVisible();
}

test("self-contained generated HTML keeps styles and interactive controls in the sandbox", async ({ page }) => {
  await configure(page, '<!doctype html><html><head><style>body { background: rgb(10, 20, 30); }</style></head><body><button id="start">Start</button><p id="score">Ready</p><script>document.getElementById("start").addEventListener("click", () => document.getElementById("score").textContent = "Playing"); document.body.dataset.ready = "yes";</script></body></html>');
  const frame = page.frameLocator('iframe[title="Artifact preview: Fixture"]');
  await expect(frame.locator("body")).toHaveCSS("background-color", "rgb(10, 20, 30)");
  // Wait until the page's own script has run (it marks the body), then click. The panel slides in, so a click in its
  // first moments can miss; retrying a missed click is what a person would do too.
  await expect(frame.locator("body")).toHaveAttribute("data-ready", "yes");
  await expect(async () => {
    await frame.getByRole("button", { name: "Start" }).click();
    await expect(frame.locator("#score")).toHaveText("Playing", { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
});

test("artifact warns when generated HTML depends on separate local assets", async ({ page }) => {
  await configure(page, '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><button>Start</button><script src="game.js"></script></body></html>');
  await expect(page.getByRole("complementary", { name: "Artifacts" }).getByText(/references separate local CSS or JavaScript/)).toBeVisible();
});
