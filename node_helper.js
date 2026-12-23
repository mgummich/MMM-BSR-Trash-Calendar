/**
 * node_helper.js — Node_Helper for MMM-BSR-Trash-Calendar
 *
 * Handles BSR API communication, caching, retry logic, and socket notifications.
 * Must use CommonJS (require/module.exports) because MagicMirror² requires it.
 */

"use strict";

const NodeHelper = require("node_helper");
const path = require("path");

try {
  process.loadEnvFile(path.join(__dirname, ".env"));
} catch (err) {
  // .env is optional; only Berlin Recycling needs it.
  if (err.code !== "ENOENT") {
    console.warn(`[MMM-BSR-Trash-Calendar] Could not read .env: ${err.message}`);
  }
}

const utils = require("./utils.js");
const { resolveBsrAddress, fetchBsrPickupDates } = require("./providers/bsr.js");
const { fetchBerlinRecyclingPortalDates } = require("./providers/berlinRecyclingPortal.js");
const { mergeProviderDates } = require("./providers/merge.js");

const CACHE_PATH = path.join(__dirname, "cache.json");
const ICONS_DIR = path.join(__dirname, "icons");

module.exports = NodeHelper.create({
  // ---------------------------------------------------------------------------
  // State variables
  // ---------------------------------------------------------------------------

  /** @type {boolean} Concurrency Guard — prevents parallel API calls */
  requestLock: false,

  /** @type {number} Current retry counter (0 = no retry active) */
  retryCount: 0,

  /** @type {ReturnType<typeof setTimeout>|null} Active retry timer */
  retryTimer: null,

  /** @type {ReturnType<typeof setTimeout>|null} Active regular update timer */
  updateTimer: null,

  /** @type {boolean} Whether a retry cycle is currently active */
  isRetrying: false,

  /** @type {object|null} Current module configuration */
  config: null,

  /** @type {string|null} Resolved address key */
  addressKey: null,

  /** @type {Array|null} Raw provider dates last sent to the frontend */
  providerDates: null,

  /**
   * Writes a prefixed message to stdout.
   * @param {string} message
   */
  log(message) {
    console.log(`[MMM-BSR-Trash-Calendar] ${message}`);
  },

  /**
   * Writes a prefixed message to stdout, but only when `config.debug` is enabled.
   * No-op before the configuration has been received.
   * @param {string} message
   */
  debug(message) {
    if (this.config?.debug) {
      this.log(`DEBUG ${message}`);
    }
  },

  /**
   * Writes a prefixed message to stderr.
   * @param {string} message
   */
  warn(message) {
    console.warn(`[MMM-BSR-Trash-Calendar] ${message}`);
  },

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Called when the helper starts. Initialises state and pre-loads utils.
   */
  start() {
    this.requestLock = false;
    this.retryCount = 0;
    this.retryTimer = null;
    this.updateTimer = null;
    this.isRetrying = false;
    this.config = null;
    this.addressKey = null;
    this.providerDates = null;

    this.log("Node helper started");
  },

  // ---------------------------------------------------------------------------
  // Socket notifications
  // ---------------------------------------------------------------------------

  /**
   * Handles incoming socket notifications from the frontend.
   * @param {string} notification
   * @param {object} payload
   */
  async socketNotificationReceived(notification, payload) {
    // Sent by the frontend after midnight: re-derive labels and drop past dates, no fetch.
    if (notification === "BSR_REFRESH_DISPLAY") {
      if (this.providerDates) {
        this.sendPickupData(this.providerDates);
      }
      return;
    }
    if (notification !== "BSR_INIT_MODULE") {
      return;
    }

    const { validateConfig } = utils;

    // 1. Validate configuration
    const validation = validateConfig(payload);
    if (validation.error) {
      this.warn(`Configuration error: ${validation.error}`);
      this.sendSocketNotification("BSR_ERROR", {
        message: validation.error,
        type: "CONFIG_ERROR",
      });
      return;
    }

    this.config = validation.config;
    this.debug(
      `Config accepted: addressKey=${this.config.addressKey ? "yes" : "no"}, ` +
        `street=${this.config.street || "-"}, maxEntries=${this.config.maxEntries}, ` +
        `categories=${this.config.categories.join(",")}, ` +
        `berlinRecycling=${this.config.berlinRecycling.enabled ? "enabled" : "disabled"}`
    );

    await this._runLocked();
  },

  /**
   * Runs one fetch cycle unless one is already running (Concurrency Guard).
   * A skipped run is safe because every exit of `_fetchAndUpdate` schedules the next run.
   * Unexpected errors start the retry cycle instead of escaping as unhandled rejections.
   */
  async _runLocked() {
    if (this.requestLock) {
      this.debug("Fetch already running; ignoring duplicate request");
      return;
    }
    this.requestLock = true;
    try {
      await this._fetchAndUpdate();
    } catch (err) {
      this.handleApiError(err);
    } finally {
      this.requestLock = false;
    }
  },

  // ---------------------------------------------------------------------------
  // Core data-fetch cycle
  // ---------------------------------------------------------------------------

  /**
   * Main data-fetch cycle: load cache, resolve address if needed, fetch dates.
   * Called on init and on each retry/update tick.
   */
  async _fetchAndUpdate() {
    const { getCachedProviderDates, isCacheValid, isCacheAddressMatch } = utils;
    this.debug("Fetch cycle started");

    // 3. Load cache
    const cache = this.loadCache();
    let cachedProviderDates = [];

    if (cache && isCacheAddressMatch(cache, this.config)) {
      cachedProviderDates = getCachedProviderDates(cache);
      this.debug(`Cache hit for current source config with ${cachedProviderDates.length} dates`);
      // Cache exists and address matches → send cached data immediately
      this.addressKey = cache.addressKey;
      this.sendPickupData(cachedProviderDates);

      // If cache is still valid → schedule next update and stop
      if (isCacheValid(cache, Date.now(), this.config.updateInterval)) {
        this.debug("Cache valid; using cached data and scheduling next update");
        // Only wait for the time left, so a restart or an early timer does not skip a refresh.
        const { updateInterval } = this.config;
        const remaining = updateInterval - (Date.now() - cache.lastFetchTimestamp);
        this.scheduleUpdate(Math.max(1000, Math.min(updateInterval, remaining)));
        return;
      }
      this.debug("Cache stale; refreshing provider data");
      // Otherwise fall through to refresh
    } else if (cache && !isCacheAddressMatch(cache, this.config)) {
      this.debug("Cache address mismatch; discarding cached address/data");
      // Address changed → discard cache, re-resolve
      this.addressKey = null;
      this.providerDates = null;
    } else {
      this.debug("No cache available");
    }

    // 4. Resolve address if we don't have one yet
    if (!this.addressKey) {
      // Use directly configured addressKey if provided, skip API lookup
      if (this.config.addressKey) {
        this.debug("Using configured BSR addressKey; skipping address lookup");
        this.addressKey = this.config.addressKey;
      } else {
        let key;
        try {
          this.debug(`Resolving BSR address for ${this.config.street} ${this.config.houseNumber}`);
          key = await this.resolveAddress(this.config.street, this.config.houseNumber);
        } catch (err) {
          if (err.type === "ADDRESS_AMBIGUOUS") {
            this.warn(err.message);
            this.handleAddressError(
              err.type,
              "Adresse nicht eindeutig, addressKey nötig (siehe Log)"
            );
          } else {
            this.handleApiError(err);
          }
          return;
        }

        if (!key) {
          this.warn("BSR address not found for the configured street and house number");
          this.handleAddressError("ADDRESS_NOT_FOUND", "Adresse nicht gefunden");
          return;
        }

        this.addressKey = key;
        this.debug("BSR address resolved");
      }
    }

    // 5. Fetch pickup dates for current + next month
    let result;
    try {
      result = await this.fetchEnabledProviderDates(cachedProviderDates);
    } catch (err) {
      this.handleApiError(err);
      return;
    }

    // 6. Success
    this.handleApiSuccess(result.dates, result.complete);
  },

  // ---------------------------------------------------------------------------
  // API methods
  // ---------------------------------------------------------------------------

  /**
   * Resolves a street address to a BSR address key.
   * @param {string} street
   * @param {string} houseNumber
   * @returns {Promise<string|null>} Address key, or null if not found
   */
  async resolveAddress(street, houseNumber) {
    return resolveBsrAddress(this.executeApiCall.bind(this), street, houseNumber);
  },

  /**
   * Fetches pickup dates for the current and next month sequentially.
   * @param {string} addressKey
   * @returns {Promise<Array>} Combined, parsed pickup dates
   */
  async fetchPickupDates(addressKey) {
    return fetchBsrPickupDates(this.executeApiCall.bind(this), utils, addressKey);
  },

  /**
   * Lists the providers to query for the current configuration.
   * `required: true` means a fetch failure aborts the whole cycle (retry logic);
   * optional providers fall back to their previously cached dates instead.
   * @returns {Array<{id: string, name: string, required: boolean, fetch: () => Promise<Array>}>}
   */
  getEnabledProviders() {
    const providers = [
      {
        id: "BSR",
        name: "BSR",
        required: true,
        fetch: () => this.fetchPickupDates(this.addressKey),
      },
    ];

    if (this.config.berlinRecycling?.enabled && this.config.berlinRecycling?.usePortal) {
      providers.push({
        id: "BERLIN_RECYCLING",
        name: "Berlin Recycling",
        required: false,
        fetch: () => this.fetchBerlinRecyclingDates(),
      });
    }

    return providers;
  },

  /**
   * Fetches all enabled providers sequentially and returns their combined raw dates.
   * When an optional provider fails, its dates from the previous cache are reused so a
   * temporary outage does not erase that provider from the cache and the display.
   * @param {Array} cachedProviderDates - Raw provider dates from the current cache
   * @returns {Promise<{dates: Array, complete: boolean}>} `complete` is false if a provider failed
   */
  async fetchEnabledProviderDates(cachedProviderDates = []) {
    const groups = [];
    let complete = true;
    for (const provider of this.getEnabledProviders()) {
      this.debug(`Fetching ${provider.name} pickup dates`);
      let dates;
      try {
        dates = await provider.fetch();
      } catch (err) {
        if (provider.required) {
          throw err;
        }
        complete = false;
        dates = cachedProviderDates.filter((d) => d.provider === provider.id);
        this.warn(
          `${provider.name} fetch failed: ${err.message}; keeping ${dates.length} cached dates`
        );
      }
      this.debug(`${provider.name} returned ${dates.length} dates`);
      groups.push(dates);
    }

    return { dates: groups.flat(), complete };
  },

  /**
   * Fetches Berlin Recycling dates via portal. Only called when the portal is enabled.
   * @returns {Promise<Array>}
   */
  async fetchBerlinRecyclingDates() {
    this.debug(
      `Trying Berlin Recycling portal; credentials=${
        process.env.BERLIN_RECYCLING_USERNAME && process.env.BERLIN_RECYCLING_PASSWORD
          ? "present"
          : "missing"
      }`
    );
    return fetchBerlinRecyclingPortalDates(this.executeApiCall.bind(this), {
      username: process.env.BERLIN_RECYCLING_USERNAME,
      password: process.env.BERLIN_RECYCLING_PASSWORD,
    });
  },

  /**
   * Merges, filters and sorts raw provider dates, then embeds SVG icon content.
   * @param {Array} providerDates
   * @returns {Array} Display-ready pickup dates
   */
  prepareDisplayDates(providerDates) {
    const today = utils.getTodayISO();
    const dates = utils.filterPastDates(
      mergeProviderDates([providerDates], this.config.categories),
      today
    );
    this.debug(`Merged and filtered to ${dates.length} dates`);

    return dates.map((d) => {
      const categoryInfo = utils.CATEGORY_MAP[d.category];
      const svgContent = categoryInfo ? utils.loadSvgIcon(ICONS_DIR, categoryInfo.svgFile) : null;
      const label = utils.getRelativeLabel(d.date, today);
      return {
        ...d,
        svgIcon: svgContent,
        label,
        dateText: label ?? utils.formatDate(d.date, this.config.dateFormat),
      };
    });
  },

  /**
   * Prepares raw provider dates for display, stores them and pushes them to the frontend.
   * @param {Array} providerDates
   * @returns {Array} The display-ready dates that were sent
   */
  sendPickupData(providerDates) {
    const datesWithIcons = this.prepareDisplayDates(providerDates);
    this.providerDates = providerDates;
    this.sendSocketNotification("BSR_PICKUP_DATA", { dates: datesWithIcons });
    this.debug("Sent pickup data to frontend");
    return datesWithIcons;
  },

  /**
   * Executes a single HTTP request with a 30-second timeout.
   * Unknown options are passed straight through to the built-in `fetch`.
   * @param {string} url
   * @param {object} [options]
   * @param {boolean} [options.allowRedirectStatus=false] - Treat 3xx as success instead of an error
   * @param {boolean} [options.includeHeaders=false] - Resolve with an envelope instead of the bare body
   * @param {"json"|"text"} [options.responseType="json"] - How to decode the response body
   * @returns {Promise<object|string|{body: object|string, cookies: string[], headers: Record<string, string>, status: number, url: string}>}
   *   The parsed body, or the envelope above when `includeHeaders` is set
   * @throws {Error} On HTTP status >= 400 (and on 3xx unless `allowRedirectStatus`), or with
   *   `type: "API_TIMEOUT"` when the request exceeds 30s
   */
  async executeApiCall(url, options = {}) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    try {
      const {
        allowRedirectStatus = false,
        includeHeaders = false,
        responseType = "json",
        ...fetchOptions
      } = options;
      const res = await fetch(url, { ...fetchOptions, signal: controller.signal });

      if (res.status >= 400 || (res.status >= 300 && !allowRedirectStatus)) {
        throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      }

      const body = responseType === "text" ? await res.text() : await res.json();
      if (!includeHeaders) {
        return body;
      }
      return {
        body,
        cookies: res.headers.getSetCookie(),
        headers: Object.fromEntries(res.headers.entries()),
        status: res.status,
        url: res.url,
      };
    } catch (err) {
      if (err.name === "AbortError") {
        const timeoutErr = new Error("API request timed out after 30s");
        timeoutErr.type = "API_TIMEOUT";
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }
  },

  // ---------------------------------------------------------------------------
  // Cache helpers
  // ---------------------------------------------------------------------------

  /**
   * Loads the cache file. Returns null on any error.
   * @returns {object|null}
   */
  loadCache() {
    return utils.loadCache(CACHE_PATH);
  },

  /**
   * Saves data to the cache file as JSON.
   * @param {object} data
   */
  saveCache(data) {
    utils.saveCache(CACHE_PATH, data);
  },

  // ---------------------------------------------------------------------------
  // Success / error handlers
  // ---------------------------------------------------------------------------

  /**
   * Called on successful data fetch.
   * Resets retry state, saves cache, sends data to frontend, schedules next update.
   * @param {Array} providerDates
   * @param {boolean} [complete=true] - False when an optional provider failed
   */
  handleApiSuccess(providerDates, complete = true) {
    this.retryCount = 0;
    this.isRetrying = false;

    // Clear any pending retry timer
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    this.sendPickupData(providerDates);
    this.debug(`Saving cache with ${providerDates.length} raw provider dates`);

    // Persist to cache. Only raw provider dates are stored; display dates are derived
    // on read so category/icon changes take effect without a refetch.
    // A failed write (read-only dir, full disk) only costs a refetch after restart.
    try {
      this.saveCache({
        cacheKey: utils.getCacheKey(this.config),
        street: this.config.street,
        houseNumber: this.config.houseNumber,
        addressKey: this.addressKey,
        providerDates,
        // 0 marks the cache stale, so a restart (e.g. after fixing .env) fetches again.
        lastFetchTimestamp: complete ? Date.now() : 0,
      });
    } catch (err) {
      this.warn(`Could not write cache: ${err.message}`);
    }

    // Restart regular update interval
    this.scheduleUpdate(this.config.updateInterval);
  },

  /**
   * Reports an address the user has to fix in the configuration. Not an outage, so this
   * ends any retry cycle and looks again at the regular interval.
   * @param {string} type
   * @param {string} message - German text shown on the mirror
   */
  handleAddressError(type, message) {
    this.sendSocketNotification("BSR_ERROR", { message, type });
    this.isRetrying = false;
    this.retryCount = 0;
    this.scheduleUpdate(this.config.updateInterval);
  },

  /**
   * Called on API error. Starts retry cycle, cancels regular interval, keeps cached data.
   * @param {Error} error
   */
  handleApiError(error) {
    this.isRetrying = true;

    // Cancel regular update timer
    if (this.updateTimer) {
      clearTimeout(this.updateTimer);
      this.updateTimer = null;
    }

    const delay = utils.calculateRetryDelay(this.retryCount);
    this.retryCount++;
    this.warn(
      `API error: ${error.message || "unknown"}; retry #${this.retryCount} in ${Math.round(
        delay / 60000
      )} minutes`
    );

    // If we have cached data, keep showing it; otherwise send an error.
    // Text on the mirror is German like the rest of the UI; details stay in the log.
    if (this.providerDates) {
      this.sendPickupData(this.providerDates);
    } else {
      const type = error.type || "API_UNREACHABLE";
      this.sendSocketNotification("BSR_ERROR", {
        message:
          type === "API_TIMEOUT"
            ? "Abfuhrtermine: Zeitüberschreitung, neuer Versuch folgt"
            : "Abfuhrtermine nicht erreichbar, neuer Versuch folgt",
        type,
      });
    }

    this.scheduleRetry(delay);
  },

  // ---------------------------------------------------------------------------
  // Scheduling
  // ---------------------------------------------------------------------------

  /**
   * Schedules the next regular update. Does nothing if a retry cycle is active.
   * @param {number} interval - Delay in milliseconds
   */
  scheduleUpdate(interval) {
    if (this.isRetrying) {
      this.debug("Skipping regular update scheduling because retry cycle is active");
      return;
    }

    if (this.updateTimer) {
      clearTimeout(this.updateTimer);
    }

    this.updateTimer = setTimeout(() => {
      this.updateTimer = null;
      this._runLocked();
    }, interval);
    this.debug(`Scheduled next regular update in ${Math.round(interval / 60000)} minutes`);
  },

  /**
   * Schedules the next retry attempt with the given delay.
   * @param {number} delay - Delay in milliseconds (from calculateRetryDelay)
   */
  scheduleRetry(delay) {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
    }

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this._runLocked();
    }, delay);
    this.debug(`Scheduled retry in ${Math.round(delay / 60000)} minutes`);
  },
});
