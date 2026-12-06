import { defineConfig } from "vitest/config"

// Effect UI's Story, HtmlScene and HtmlPlay harnesses run in plain Node: no DOM
// environment, no browser.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"]
  }
})
