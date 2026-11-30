import { expect, test } from "@playwright/test";
import { createPipelineFile } from "../../components/pipeline/pipeline-file";

// Uses the real server: its library and schedules live in the test data folder set in playwright.config.ts.
const pipeline = createPipelineFile({
  name: "Scheduled brief", input: "saved input",
  graph: {
    nodes: [
      { id: "start", type: "start", x: 0, y: 0, label: "Start" },
      { id: "write", type: "model", x: 100, y: 0, label: "Write", modelId: "writer", prompt: "Write." },
      { id: "output", type: "output", x: 200, y: 0, label: "Output" },
    ],
    edges: [{ id: "e1", from: "start", to: "write", port: "out" }, { id: "e2", from: "write", to: "output", port: "out" }],
  },
}, [{ id: "writer", name: "Writer", model: "vendor/writer", baseUrl: "https://example.com/v1", contextWindow: 8192 }], []);

test("a schedule is created from the server library and run now reports why it could not start", async ({ page, request, baseURL }) => {
  const saved = await request.post("/api/pipeline", { headers: { Origin: baseURL!, "Content-Type": "application/json" }, data: { mode: "library-save", content: pipeline, overwrite: true } });
  expect(saved.ok()).toBe(true);
  const file = (await saved.json()).file as string;

  await page.goto("/builder?tab=runs");
  const schedules = page.getByRole("region", { name: "Schedules" });
  await schedules.getByRole("button", { name: "New schedule" }).click();
  const form = page.getByRole("form", { name: "New schedule" });
  await form.getByLabel("Name").fill("Morning brief");
  await expect(form.getByLabel("Pipeline").locator("option", { hasText: "Scheduled brief" })).toHaveCount(1);
  await form.getByLabel("Pipeline").selectOption(file);
  await form.getByLabel("Repeat").selectOption("weekdays");
  await form.getByLabel("Time of day").fill("07:00");
  await form.getByLabel("Time zone").fill("Europe/Berlin");
  await form.getByLabel("Webhook").fill("https://hooks.example.com/fake-test-token");
  await form.getByRole("button", { name: "Save schedule" }).click();

  const item = schedules.getByRole("listitem", { name: "Schedule Morning brief" });
  await expect(item).toContainText("Weekdays at 07:00 (Europe/Berlin)");
  await expect(item).toContainText("webhook");
  await expect(item).toContainText(/Next run: .+/);

  const listed = await request.post("/api/pipeline", { headers: { Origin: baseURL!, "Content-Type": "application/json" }, data: { mode: "schedule-list" } });
  expect(JSON.stringify(await listed.json())).not.toContain("fake-test-token");

  // The test server has no model keys, so the run is skipped with the reason shown.
  await item.getByRole("button", { name: "Run now" }).click();
  await expect(schedules.getByRole("alert")).toContainText("Missing API keys");
  await expect(item).toContainText("Skipped");

  await item.getByRole("button", { name: "Disable" }).click();
  await expect(item).toContainText("(paused)");
  page.once("dialog", (dialog) => void dialog.accept());
  await item.getByRole("button", { name: "Delete" }).click();
  await expect(schedules.getByText("No schedules yet.")).toBeVisible();
});
