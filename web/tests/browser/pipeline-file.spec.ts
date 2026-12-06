import { readFile, writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("a pipeline exports without keys and imports back as an unsaved draft", async ({ page }, testInfo) => {
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Share…" }).click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download file", exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("Untitled-pipeline.whittle.json");
  const path = testInfo.outputPath("exported.whittle.json");
  await download.saveAs(path);
  const file = JSON.parse(await readFile(path, "utf8"));
  expect(file.format).toBe("whittle.pipeline");
  expect(JSON.stringify(file)).not.toContain("apiKey");

  await page.getByLabel("Import pipeline file").setInputFiles(path);
  await expect(page.getByText(/Imported "Untitled pipeline \(imported\)"/)).toBeVisible();
  await expect(page.getByText("Untitled pipeline (imported) (unsaved)")).toBeVisible();

  const bad = testInfo.outputPath("bad.json");
  await writeFile(bad, JSON.stringify({ format: "something-else" }));
  await page.getByLabel("Import pipeline file").setInputFiles(bad);
  await expect(page.getByText("This is not a Whittle pipeline file.")).toBeVisible();
});

test("a pipeline copied as text can be pasted back in", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Share…" }).click();
  await page.getByRole("button", { name: "Copy as text", exact: true }).click();
  await expect(page.getByText(/Copied "Untitled pipeline" as text/).first()).toBeVisible();
  const shared = await page.evaluate(() => navigator.clipboard.readText());
  expect(shared).toContain("# Whittle pipeline: Untitled pipeline");
  expect(shared).toContain("```whittle-pipeline");
  await page.getByRole("button", { name: "More pipeline actions" }).click();
  await page.getByRole("menuitem", { name: "Import…" }).click();
  await page.getByLabel("Shared pipeline text").fill(`Here is my pipeline:\n\n${shared}`);
  await page.getByRole("button", { name: "Import pasted pipeline" }).click();
  await expect(page.getByText("Untitled pipeline (imported) (unsaved)")).toBeVisible();
});
