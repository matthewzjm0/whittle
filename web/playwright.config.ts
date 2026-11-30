import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

// Keep the server's pipeline library and run history out of the developer's real folders.
const testData = path.join(os.tmpdir(), `whittle-browser-tests-${process.pid}`);

export default defineConfig({
  testDir: "./tests/browser",
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:3197",
    browserName: "chromium",
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : undefined,
  },
  webServer: {
    command: "npm run start -- -p 3197",
    url: "http://127.0.0.1:3197/builder",
    reuseExistingServer: false,
    env: { WHITTLE_PIPELINES_DIR: path.join(testData, "pipelines"), PIPELINE_RUNS_DIR: path.join(testData, "runs") },
    timeout: 120_000,
  },
});
