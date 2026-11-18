import { expect, test } from "@playwright/test";

// Re-clicking the same output-to-input pair removes the wire (toggle semantics).
test("reconnecting an existing wire removes it", async ({ page }) => {
  await page.goto("/builder?tab=pipeline");

  // Add a Team block from the canvas "+ Block" popover.
  await page.getByRole("button", { name: "+ Block" }).click();
  await page.locator('[aria-label="Add a block"]').getByRole("button", { name: "Delegated block" }).click();
  const teamIn = page.locator("article", { hasText: "Delegated block" }).getByRole("button", { name: /: input port/ });
  const canvasStatus = page.locator('[aria-label="Pipeline canvas"] p[role="status"]');
  await expect(teamIn).toBeVisible();

  // Wire Start's output to the Team input.
  await page.getByRole("button", { name: "Start: output port" }).click();
  await teamIn.click();
  await expect(page.locator("article", { hasText: "Delegated block" }).getByRole("button", { name: /: input port, connected/ })).toBeVisible();
  await expect(canvasStatus).toContainText("Connection added.");

  // Redo the exact same gesture: the wire is removed instead of erroring.
  await page.getByRole("button", { name: "Start: output port" }).click();
  await page.locator("article", { hasText: "Delegated block" }).getByRole("button", { name: /: input port, connected/ }).click();
  await expect(teamIn).toBeVisible();
  await expect(page.locator("article", { hasText: "Delegated block" }).getByRole("button", { name: /: input port, connected/ })).toHaveCount(0);
  await expect(canvasStatus).toContainText("Connection removed.");

  // Re-wire, then remove again from the other side: input first, output second.
  await page.getByRole("button", { name: "Start: output port" }).click();
  await teamIn.click();
  await expect(page.locator("article", { hasText: "Delegated block" }).getByRole("button", { name: /: input port, connected/ })).toBeVisible();
  await teamIn.click();
  await page.getByRole("button", { name: "Start: output port, connected" }).click();
  await expect(page.locator("article", { hasText: "Delegated block" }).getByRole("button", { name: /: input port, connected/ })).toHaveCount(0);
  await expect(canvasStatus).toContainText("Connection removed.");
});
