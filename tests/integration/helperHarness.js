/**
 * tests/integration/helperHarness.js
 * Loads the real node_helper.js with the MagicMirror base class and `fetch` replaced.
 * Not a test file itself (vitest only picks up *.test.js).
 */

import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const NODE_HELPER_FILE = path.resolve(TEST_DIR, "../../node_helper.js");
export const requireFromNodeHelper = createRequire(NODE_HELPER_FILE);

/**
 * Evaluates node_helper.js in a fresh module scope.
 * @param {{fetchFn?: Function}} [options] - Replacement for the global `fetch`, scoped to this helper
 * @returns {object} The helper definition passed to NodeHelper.create()
 */
export function loadHelper({ fetchFn = globalThis.fetch } = {}) {
  const source = fs.readFileSync(NODE_HELPER_FILE, "utf8");
  const module = { exports: {} };
  const localRequire = (request) => {
    if (request === "node_helper") {
      return { create: (definition) => definition };
    }
    return requireFromNodeHelper(request);
  };
  const wrapped = `(function (require, module, exports, __dirname, __filename, fetch) { ${source}\n})`;
  const script = new vm.Script(wrapped, { filename: NODE_HELPER_FILE });
  const fn = script.runInThisContext();
  fn(
    localRequire,
    module,
    module.exports,
    path.dirname(NODE_HELPER_FILE),
    NODE_HELPER_FILE,
    fetchFn
  );
  return module.exports;
}

/**
 * Creates the real helper wired to mocked fetch and fs, with notifications captured.
 * Timers are not started: `scheduleRetry`/`scheduleUpdate` only record their delay
 * unless `realTimers` is set.
 * @param {{fetchFn?: Function, fsFn?: {readFileSync: Function, writeFileSync: Function}, realTimers?: boolean}} [options]
 */
export function createTestableHelper({ fetchFn, fsFn, realTimers = false } = {}) {
  const helper = loadHelper({
    fetchFn: fetchFn ?? (() => Promise.reject(new Error("fetch not configured"))),
  });
  const sent = [];
  helper.sendSocketNotification = (notification, payload) => {
    sent.push({ notification, payload });
  };
  helper.getSentNotifications = () => sent;
  helper.clearNotifications = () => {
    sent.length = 0;
  };
  helper.log = () => {};
  helper.warn = () => {};

  const fsImpl = fsFn ?? {
    readFileSync: () => {
      throw new Error("no cache");
    },
    writeFileSync: () => {},
  };
  helper.loadCache = () => {
    try {
      return JSON.parse(fsImpl.readFileSync("cache.json", "utf8"));
    } catch {
      return null;
    }
  };
  helper.saveCache = (data) => fsImpl.writeFileSync("cache.json", JSON.stringify(data), "utf8");

  if (!realTimers) {
    helper.scheduleRetry = (delay) => {
      helper._lastScheduledRetryDelay = delay;
    };
    helper.scheduleUpdate = (interval) => {
      if (!helper.isRetrying) {
        helper._lastScheduledUpdateInterval = interval;
      }
    };
  }

  helper.start();
  return helper;
}
