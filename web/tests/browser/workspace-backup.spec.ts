import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("a workspace backup downloads without keys and restores after a preview", async ({ page }, testInfo) => {
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("textbox", { name: "Pipeline name" }).fill("Backed up pipeline");
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  const backup = page.getByRole("group", { name: "Workspace backup" });
  const [download] = await Promise.all([page.waitForEvent("download"), backup.getByRole("button", { name: "Download backup" }).click()]);
  const path = testInfo.outputPath("backup.json");
  await download.saveAs(path);
  const text = await readFile(path, "utf8");
  expect(JSON.parse(text).format).toBe("whittle.workspace");
  expect(text).toContain("Backed up pipeline");
  expect(text).not.toContain("apiKey");

  await page.getByRole("button", { name: "Pipelines", exact: true }).click();
  await page.getByRole("textbox", { name: "Pipeline name" }).fill("Changed after backup");
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await page.getByLabel("Choose workspace backup").setInputFiles(path);
  const preview = page.getByRole("region", { name: "Restore preview" });
  await expect(preview).toContainText("1 pipelines");
  await preview.getByRole("button", { name: "Replace workspace" }).click();
  await expect(page.getByText(/Workspace restored/)).toBeVisible();
  await page.getByRole("button", { name: "Pipelines", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Pipeline name" })).toHaveValue("Backed up pipeline");
});
