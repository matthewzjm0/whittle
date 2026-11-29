import { expect, test } from "@playwright/test";
import { initialState } from "../../components/pipeline/studio-state";

test("chat renders formulas safely, preserves raw messages, and offers math input", async ({ page }) => {
  const state = initialState();
  state.models = [{ id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 8192 }];
  state.conversations = [{ id: "c", title: "Fixture", modelId: "m", pipelineId: null, system: "", historyLimit: 40, messages: [] }];
  state.activeConversationId = "c";
  await page.addInitScript((value) => localStorage.setItem("pipeline-studio.v1", JSON.stringify(value)), state);
  let payload: { messages: { role: string; content: string }[] } | undefined;
  const answer = 'Result: \\(\\frac{1}{2}\\) and $x^2$\n\\[a+b=c\\]\nPrices $5 and $10.\n`$notmath$`\n\\(\\notarealcommand\\)\n<img src=x onerror="window.mathXss=1">';
  await page.route("**/api/pipeline", (route) => {
    payload = route.request().postDataJSON();
    return route.fulfill({ json: { text: answer } });
  });
  await page.goto("/builder?tab=chat");
  await page.getByRole("button", { name: "Math", exact: true }).click();
  await page.getByRole("button", { name: "Inline formula" }).click();
  const input = page.getByRole("textbox", { name: "Message" });
  await expect(input).toHaveValue("\\(x^2\\)");
  await expect(page.getByText("Preview", { exact: true })).toBeVisible();
  await expect(page.locator('[aria-label="Math input tools"] .katex')).toHaveCount(1);
  await page.getByRole("button", { name: /^Send/ }).click();
  await expect(page.getByText("Prices $5 and $10.", { exact: false })).toBeVisible();
  const assistant = page.locator("article").filter({ hasText: "Prices $5 and $10." });
  await expect(assistant.locator(".katex")).toHaveCount(3);
  await expect(assistant).toContainText("`$notmath$`");
  await expect(assistant).toContainText("\\(\\notarealcommand\\)");
  await expect(assistant.locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as Window & { mathXss?: number }).mathXss)).toBeUndefined();
  expect(payload?.messages.at(-1)?.content).toBe("\\(x^2\\)");
  await expect(page.getByRole("button", { name: "Copy", exact: true }).last()).toBeVisible();
});
