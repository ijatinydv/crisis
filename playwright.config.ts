import { defineConfig } from "@playwright/test";

// this enables deterministic supabase configuration only for authenticated browser scenarios
const sharedE2eEnabled = process.env.E2E_SHARED_MODE === "1";

export default defineConfig({
  testDir: "./tests/e2e",
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:5173",
    browserName: "chromium",
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: "python -m uvicorn apps.api.main:app --host 127.0.0.1 --port 8000",
      url: "http://127.0.0.1:8000/openapi.json",
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: { MEDSUPPLY_DB_PATH: "./test-results/e2e.sqlite3" },
    },
    {
      command: "npm --prefix apps/web run dev -- --host 127.0.0.1 --port 5173 --strictPort",
      url: "http://127.0.0.1:5173",
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: {
        VITE_SUPABASE_URL: sharedE2eEnabled ? "http://127.0.0.1:5173" : "",
        VITE_SUPABASE_PUBLISHABLE_KEY: sharedE2eEnabled ? "e2e-publishable-key" : "",
      },
    },
  ],
});
