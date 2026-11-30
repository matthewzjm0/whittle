import { expect, test } from "@playwright/test";

test("typing with no conversation starts one and keeps the text", async ({ page }) => {
  await page.goto("/builder?tab=chat");
  const message = page.getByRole("textbox", { name: "Message" });
  await expect(message).toBeEnabled();
  await message.pressSequentially("Hello");
  await expect(message).toHaveValue("Hello");
  await expect(page.getByRole("button", { name: /^Delete New conversation/ })).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("pipeline-studio.v1") ?? "{}").conversations?.length ?? 0)).toBe(1);
});
