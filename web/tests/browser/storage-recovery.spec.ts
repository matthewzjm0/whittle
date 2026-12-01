import { expect, test } from "@playwright/test";

const key = "pipeline-studio.v1";
const unreadable = JSON.stringify({ version: 999, pipelines: "not a list" });

test("an unreadable saved workspace is never overwritten until the user chooses to start fresh", async ({ page }) => {
  await page.addInitScript(([storageKey, value]) => {
    // Only seed once: a reload after "Start fresh" must see what the app saved.
    if (!sessionStorage.getItem("seeded")) { localStorage.setItem(storageKey, value); sessionStorage.setItem("seeded", "1"); }
  }, [key, unreadable]);
  await page.goto("/builder?tab=pipeline");
  const banner = page.getByRole("alert").filter({ hasText: "could not be loaded, so nothing is being saved" });
  await expect(banner).toBeVisible();
  await expect(page.getByText("Not saving: saved workspace unreadable")).toBeVisible();
  // Edits are not written while the banner is up.
  await page.getByRole("textbox", { name: "Pipeline name" }).fill("Edited while locked");
  await page.waitForTimeout(1500);
  expect(await page.evaluate((storageKey) => localStorage.getItem(storageKey), key)).toBe(unreadable);
  // The raw data can be downloaded before it is replaced.
  const download = page.waitForEvent("download");
  await banner.getByRole("button", { name: "Download saved data" }).click();
  expect((await download).suggestedFilename()).toBe("whittle-unreadable-workspace.json");
  // Starting fresh keeps a copy of the old text and saves normally again.
  await banner.getByRole("button", { name: "Start fresh and save" }).click();
  await expect(banner).toHaveCount(0);
  await page.getByRole("textbox", { name: "Pipeline name" }).fill("Saved after unlocking");
  await expect.poll(() => page.evaluate((storageKey) => localStorage.getItem(storageKey) ?? "", key)).toContain("Saved after unlocking");
  expect(await page.evaluate((storageKey) => localStorage.getItem(`${storageKey}.unreadable`), key)).toBe(unreadable);
});

test("a second tab that saves the workspace stops this tab from overwriting it", async ({ page, context }) => {
  await page.goto("/builder?tab=pipeline");
  await page.getByRole("textbox", { name: "Pipeline name" }).fill("First tab");
  await expect.poll(() => page.evaluate((storageKey) => localStorage.getItem(storageKey) ?? "", key)).toContain("First tab");
  // Let the first tab's autosave (about a second after the edit) land first; a write after the second tab opened
  // would rightly make the second tab stop saving instead.
  await page.waitForTimeout(2000);
  const other = await context.newPage();
  await other.goto("/builder?tab=pipeline");
  await other.getByRole("textbox", { name: "Pipeline name" }).fill("Second tab");
  await expect.poll(() => other.evaluate((storageKey) => localStorage.getItem(storageKey) ?? "", key)).toContain("Second tab");
  await expect(page.getByRole("alert").filter({ hasText: "open in another tab" })).toBeVisible();
  // The first tab's later edits do not replace what the second tab saved.
  await page.getByRole("textbox", { name: "Pipeline name" }).fill("Stale first tab");
  await page.waitForTimeout(1500);
  expect(await page.evaluate((storageKey) => localStorage.getItem(storageKey) ?? "", key)).toContain("Second tab");
  await other.close();
});
