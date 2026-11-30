import { readFile, writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("a pipeline exports without keys and imports back as an unsaved draft", async ({ page }, testInfo) => {
  await page.goto("/builder?tab=pipeline");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Export pipeline", exact: true }).click(),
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
