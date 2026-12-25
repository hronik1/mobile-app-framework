import { defineConfig, devices } from "@playwright/test"

export default defineConfig({
  testDir: "./e2e",
  reporter: "line",
  use: {
    ...devices["Pixel 7"],
    baseURL: "http://localhost:5173",
  },
  webServer: {
    command: "bun e2e/serve.ts",
    url: "http://localhost:5173",
    reuseExistingServer: false,
  },
})
