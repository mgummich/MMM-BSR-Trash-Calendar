import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "tests/unit/**/*.test.js",
      "tests/property/**/*.property.js",
      "tests/integration/**/*.test.js",
    ],
    passWithNoTests: true,
    // Berlin time, so tests catch UTC-vs-local date bugs on any machine or CI runner.
    env: { TZ: "Europe/Berlin" },
  },
});
