import { expect, test } from "@playwright/test";

test("switching right after an edit saves it, and the previous pipeline keeps its tab", async ({ page }) => {
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("textbox", { name: "Pipeline name" }).fill("Quick edit");
  await page.getByRole("button", { name: "+ New pipeline" }).click();
  const tabs = page.getByRole("tablist", { name: "Open pipelines" });
  await expect(tabs.getByRole("tab", { name: /Quick edit/ })).toBeVisible();
  await expect(page.getByText("Quick edit (unsaved)")).toHaveCount(0);
  await expect(page.getByText("Pipeline 2 (unsaved)")).toHaveCount(0);
});

test("pipeline edits autosave after a pause", async ({ page }) => {
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("textbox", { name: "Pipeline name" }).fill("Autosaved one");
  await expect(page.getByText("Autosaved one (unsaved)")).toBeVisible();
  await expect(page.getByText("Autosaved one (unsaved)")).toHaveCount(0, { timeout: 5000 });
  await expect(page.getByRole("button", { name: /^Autosaved one/ }).first()).toBeVisible();
});

test("opened pipelines become tabs that can be switched and closed", async ({ page }) => {
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("button", { name: "+ New pipeline" }).click();
  const tabs = page.getByRole("tablist", { name: "Open pipelines" });
  await expect(tabs.getByRole("tab")).toHaveCount(2);
  await tabs.getByRole("tab", { name: /Untitled pipeline/ }).click();
  await expect(tabs.getByRole("tab", { name: /Untitled pipeline/ })).toHaveAttribute("aria-selected", "true");
  await tabs.getByRole("button", { name: "Close Pipeline 2 tab" }).click();
  await expect(tabs.getByRole("tab")).toHaveCount(1);
  await page.reload();
  await expect(page.getByRole("tablist", { name: "Open pipelines" }).getByRole("tab")).toHaveCount(1);
});

test("pipelines can be starred and found by searching their prompts", async ({ page }) => {
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("button", { name: "+ New pipeline" }).click();
  await page.getByRole("textbox", { name: "Pipeline name" }).fill("Weekly digest");
  await page.getByRole("button", { name: "Star Weekly digest" }).click();
  await expect(page.getByRole("button", { name: "Unstar Weekly digest" })).toHaveAttribute("aria-pressed", "true");
  const search = page.getByRole("textbox", { name: "Search pipelines" });
  await search.fill("digest");
  await expect(page.getByRole("button", { name: /^Untitled pipeline/ })).toHaveCount(0);
  await search.fill("");
  await page.getByRole("button", { name: "Show starred pipelines only" }).click();
  await expect(page.getByRole("button", { name: /^Weekly digest/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Untitled pipeline/ })).toHaveCount(0);
});

test("an encrypted share code imports only with its password", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("button", { name: "Share code", exact: true }).click();
  await page.getByLabel("Share code password", { exact: true }).fill("open sesame");
  await page.getByRole("button", { name: "Copy encrypted code" }).click();
  await expect(page.getByText(/Copied an encrypted share code/).first()).toBeVisible();
  const code = await page.evaluate(() => navigator.clipboard.readText());
  expect(code).toMatch(/^WHITTLE1E\./);
  await page.getByRole("button", { name: "Paste pipeline", exact: true }).click();
  await page.getByLabel("Shared pipeline text").fill(code);
  await page.getByLabel("Pasted share code password").fill("wrong guess");
  await page.getByRole("button", { name: "Import pasted pipeline" }).click();
  await expect(page.getByText(/Wrong password/).first()).toBeVisible();
  await page.getByLabel("Pasted share code password").fill("open sesame");
  await page.getByRole("button", { name: "Import pasted pipeline" }).click();
  await expect(page.getByText("Untitled pipeline (imported) (unsaved)").first()).toBeVisible();
});

test("a pipeline can be published for agents, and republishing asks before replacing", async ({ page }) => {
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("textbox", { name: "Pipeline name" }).fill(`Agent pipeline ${Date.now()}`);
  await page.getByRole("button", { name: "Publish to agents" }).click();
  await expect(page.getByText(/Published "Agent pipeline \d+" for agents/).first()).toBeVisible();
  page.once("dialog", (dialog) => { expect(dialog.message()).toContain("already published"); void dialog.accept(); });
  await page.getByRole("button", { name: "Publish to agents" }).click();
  await expect(page.getByText(/Published "Agent pipeline \d+" for agents/).first()).toBeVisible();
});

test("a pipeline description is edited in the Inspector, shown in the list and found by search", async ({ page }) => {
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("button", { name: "Add a description so agents know when to use this pipeline" }).click();
  const details = page.getByRole("group", { name: "Pipeline details" });
  await details.getByRole("textbox", { name: "Description" }).fill("Turns meeting notes into action items.");
  await details.getByRole("textbox", { name: "Example input" }).fill("Notes from Monday standup");
  await expect(page.getByRole("button", { name: "Turns meeting notes into action items.", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "+ New pipeline" }).click();
  await page.getByRole("textbox", { name: "Search pipelines" }).fill("action items");
  await expect(page.getByRole("button", { name: /^Untitled pipeline.*Turns meeting notes into action items\./ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Pipeline 2/ })).toHaveCount(0);
});
