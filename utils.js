/**
 * utils.js — Pure utility functions for MMM-BSR-Trash-Calendar
 */
"use strict";

/**
 * A single trash pickup appointment in the module's internal, provider-neutral shape.
 * @typedef {object} PickupDate
 * @property {string} date - ISO date string "YYYY-MM-DD"
 * @property {string} category - Category code, e.g. "HM" (see {@link CATEGORY_MAP})
 * @property {string} categoryName - Human-readable category name, falls back to the raw code
 * @property {string} color - Hex colour for the category, empty string for unknown codes
 * @property {string} icon - Font Awesome class for the category, empty string for unknown codes
 * @property {string} disposalCompany - Name of the disposal company
 * @property {string} warningText - Provider warning/notice, empty string when absent
 * @property {string} [provider] - Provider id that produced this entry ("BSR", "BERLIN_RECYCLING")
 */

/**
 * Persisted cache file contents.
 * @typedef {object} CacheData
 * @property {string} [cacheKey] - Key from {@link getCacheKey}; absent in caches written by older versions
 * @property {string} street
 * @property {string} houseNumber
 * @property {string|null} addressKey - Resolved BSR address key
 * @property {PickupDate[]} [providerDates] - Raw provider dates (current format)
 * @property {PickupDate[]} [pickupDates] - Legacy field from older cache versions
 * @property {number} lastFetchTimestamp - Unix timestamp in ms of the last successful fetch
 */

const fs = require("fs");

/** @type {Map<string, string|null>} Memoized SVG icon file contents, keyed by absolute path */
const svgIconCache = new Map();

/** @type {Record<string, {name: string, color: string, icon: string, svgFile: string}>} */
const CATEGORY_MAP = {
  BI: { name: "Biogut", color: "#8B4513", icon: "fa-seedling", svgFile: "BI.svg" },
  HM: { name: "Hausmüll", color: "#808080", icon: "fa-trash", svgFile: "HM.svg" },
  LT: { name: "Laubtonne", color: "#228B22", icon: "fa-leaf", svgFile: "LT.svg" },
  WS: { name: "Wertstoffe", color: "#FFD700", icon: "fa-recycle", svgFile: "WS.svg" },
  WB: { name: "Weihnachtsbaum", color: "#006400", icon: "fa-tree", svgFile: "WB.svg" },
  PP: { name: "Papier", color: "#1E88E5", icon: "fa-newspaper", svgFile: null },
  GL: { name: "Glas", color: "#43A047", icon: "fa-wine-bottle", svgFile: null },
  GW: { name: "Gewerbeabfall", color: "#6D4C41", icon: "fa-dumpster", svgFile: null },
};

/**
 * Parses a BSR API calendar response into an array of PickupDate objects.
 * Only returns future dates (>= today), sorted ascending by date.
 * @param {object} apiResponse - BSR API CalendarEventsResponse
 * @param {string} [today] - ISO date string "YYYY-MM-DD" (defaults to current date)
 * @returns {PickupDate[]}
 * @throws {Error} If apiResponse is invalid
 */
function parsePickupDates(apiResponse, today) {
  if (
    apiResponse === null ||
    apiResponse === undefined ||
    typeof apiResponse !== "object" ||
    !("dates" in apiResponse)
  ) {
    throw new Error("Invalid API response: missing 'dates' field");
  }

  const { dates } = apiResponse;

  if (dates === null || typeof dates !== "object" || Array.isArray(dates)) {
    throw new Error("Invalid API response: 'dates' must be a non-null object");
  }

  const todayStr = today ?? getTodayISO();
  const result = [];

  for (const [, entries] of Object.entries(dates)) {
    if (!Array.isArray(entries)) {
      continue;
    }

    for (const entry of entries) {
      if (!entry.category) {
        throw new Error("Invalid API response: entry missing 'category' field");
      }
      if (!entry.serviceDate_actual) {
        throw new Error("Invalid API response: entry missing 'serviceDate_actual' field");
      }

      // Convert "dd.MM.yyyy" → "YYYY-MM-DD"
      const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(entry.serviceDate_actual);
      if (!match) {
        throw new Error("Invalid API response: 'serviceDate_actual' is not dd.MM.yyyy");
      }
      const [, dd, mm, yyyy] = match;
      const isoDate = `${yyyy}-${mm}-${dd}`;

      const categoryInfo = CATEGORY_MAP[entry.category];

      result.push({
        date: isoDate,
        category: entry.category,
        categoryName: categoryInfo ? categoryInfo.name : entry.category,
        color: categoryInfo ? categoryInfo.color : "",
        icon: categoryInfo ? categoryInfo.icon : "",
        disposalCompany: entry.disposalComp ?? "",
        warningText: entry.warningText ?? "",
      });
    }
  }

  return sortByDate(filterPastDates(result, todayStr));
}

/**
 * Returns the local calendar date as "YYYY-MM-DD".
 * Local, not UTC: pickups are Berlin dates and the mirror runs on Berlin time, so
 * `toISOString()` would still report yesterday between 00:00 and 01:00/02:00.
 * @param {Date} [now] - Reference date (defaults to the current time)
 * @returns {string}
 */
function getTodayISO(now = new Date()) {
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${mm}-${dd}`;
}

/**
 * Filters an array of PickupDate objects to only include the given categories.
 * @param {PickupDate[]} dates
 * @param {string[]} categories - Array of category codes to keep
 * @returns {PickupDate[]}
 */
function filterByCategories(dates, categories) {
  const catSet = new Set(categories);
  return dates.filter((d) => catSet.has(d.category));
}

/**
 * Sorts an array of PickupDate objects ascending by date.
 * Does not mutate the original array.
 * @param {PickupDate[]} dates
 * @returns {PickupDate[]}
 */
function sortByDate(dates) {
  return [...dates].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * Removes pickup dates that are strictly before today.
 * @param {PickupDate[]} dates
 * @param {string} today - ISO date string "YYYY-MM-DD"
 * @returns {PickupDate[]}
 */
function filterPastDates(dates, today) {
  return dates.filter((d) => d.date >= today);
}

/**
 * Formats an ISO date string according to the given format pattern.
 * Supported tokens: dd, MM, yyyy, yy
 * @param {string} date - ISO date string "YYYY-MM-DD"
 * @param {string} format - Format string (e.g. "dd.MM.yyyy")
 * @returns {string}
 */
function formatDate(date, format) {
  const [yyyy, mm, dd] = date.split("-");
  return format
    .replace("dd", dd)
    .replace("MM", mm)
    .replace("yyyy", yyyy)
    .replace("yy", yyyy.slice(-2));
}

/**
 * Returns "Heute" if date equals today, "Morgen" if date equals tomorrow, or null otherwise.
 * @param {string} date - ISO date string "YYYY-MM-DD"
 * @param {string} today - ISO date string "YYYY-MM-DD"
 * @returns {"Heute" | "Morgen" | null}
 */
function getRelativeLabel(date, today) {
  if (date === today) {
    return "Heute";
  }
  // Compute tomorrow from today
  const todayDate = new Date(today + "T00:00:00Z");
  todayDate.setUTCDate(todayDate.getUTCDate() + 1);
  const tomorrow = todayDate.toISOString().slice(0, 10);
  if (date === tomorrow) {
    return "Morgen";
  }
  return null;
}

/**
 * Returns the display info for a category code.
 * @param {string} code - Category code ("BI", "HM", etc.)
 * @returns {{ name: string, color: string, icon: string } | null}
 */
function getCategoryDisplay(code) {
  return CATEGORY_MAP[code] ?? null;
}

/**
 * Validates the module configuration.
 * Accepts either (street + houseNumber) or (addressKey) as identification.
 * @param {object} config
 * @returns {{ config: object } | { error: string }}
 */
function validateConfig(config) {
  const hasAddressKey = config && typeof config.addressKey === "string" && config.addressKey !== "";
  const hasStreet = config && typeof config.street === "string" && config.street !== "";
  const houseNumber = Number.isSafeInteger(config?.houseNumber)
    ? String(config.houseNumber)
    : config?.houseNumber;
  const hasHouseNumber = typeof houseNumber === "string" && houseNumber !== "";

  if (!hasAddressKey && !(hasStreet && hasHouseNumber)) {
    const missing = [];
    if (!hasAddressKey && !hasStreet) {
      missing.push("street");
    }
    if (!hasAddressKey && !hasHouseNumber) {
      missing.push("houseNumber");
    }
    return { error: `Fehlende Konfiguration: ${missing.join(", ")}` };
  }

  if (
    config.updateInterval !== undefined &&
    config.updateInterval !== null &&
    (!Number.isSafeInteger(config.updateInterval) ||
      config.updateInterval < 60000 ||
      config.updateInterval > 2147483647)
  ) {
    return {
      error: "Ungültiges updateInterval: ganze Zahl zwischen 60000 und 2147483647 erwartet",
    };
  }

  if (
    config.maxEntries !== undefined &&
    config.maxEntries !== null &&
    (!Number.isSafeInteger(config.maxEntries) || config.maxEntries < 1)
  ) {
    return { error: "Ungültiges maxEntries: ganze Zahl ab 1 erwartet" };
  }

  if (
    config.categories !== undefined &&
    config.categories !== null &&
    !Array.isArray(config.categories)
  ) {
    return { error: 'Ungültige categories: Liste erwartet, z. B. ["HM", "BI"]' };
  }

  const berlinRecycling = {
    enabled: config.berlinRecycling?.enabled ?? false,
    usePortal: config.berlinRecycling?.usePortal ?? true,
  };

  return {
    config: {
      ...config,
      addressKey: config.addressKey || null,
      street: config.street || "",
      houseNumber: houseNumber || "",
      dateFormat: config.dateFormat || "dd.MM.yyyy",
      maxEntries: config.maxEntries ?? 5,
      updateInterval: config.updateInterval ?? 86400000,
      categories: sanitizeCategories(config.categories ?? []),
      debug: config.debug ?? false,
      berlinRecycling,
    },
  };
}

/**
 * Builds the cache identity key for a configuration.
 * The key covers the address and the set of enabled providers, so changing either
 * invalidates the cache (see {@link isCacheAddressMatch}).
 * @param {object} config - Validated module configuration
 * @returns {string} Stable JSON string used as the cache key
 */
function getCacheKey(config) {
  const address = config.addressKey
    ? { addressKey: config.addressKey }
    : { street: config.street || "", houseNumber: config.houseNumber || "" };
  const providers = {
    bsr: true,
    berlinRecycling: Boolean(config.berlinRecycling?.enabled && config.berlinRecycling?.usePortal),
  };

  return JSON.stringify({
    // 3: discards address keys that older versions guessed from ambiguous lookups
    version: 3,
    address,
    providers,
  });
}

/**
 * Reads the raw provider dates out of a cache object.
 * Falls back to the legacy `pickupDates` field so caches written by older versions
 * keep working, and returns an empty array when neither field is usable.
 * Damaged entries are dropped so they cannot break rendering on every start.
 * @param {CacheData} cache
 * @returns {PickupDate[]}
 */
function getCachedProviderDates(cache) {
  const dates = [cache.providerDates, cache.pickupDates].find(Array.isArray) ?? [];
  return dates.filter((d) => typeof d?.date === "string");
}

/**
 * Checks whether the cache is still valid: the update interval has not expired
 * and the cache still contains at least one date that is not in the past.
 * @param {CacheData} cache
 * @param {number} now - Current Unix timestamp in ms
 * @param {number} interval - Update interval in ms
 * @returns {boolean}
 */
function isCacheValid(cache, now, interval) {
  // Negated so a missing or damaged timestamp (NaN) counts as expired.
  if (!(now - cache.lastFetchTimestamp < interval)) {
    return false;
  }
  const today = getTodayISO(new Date(now));
  const hasFuture = getCachedProviderDates(cache).some((d) => d.date >= today);
  return hasFuture;
}

/**
 * Checks whether the cache address matches the current configuration.
 * Prefers the versioned cache key and falls back to the plain address fields
 * for caches written before the key existed.
 * @param {CacheData} cache
 * @param {object} config - Module configuration
 * @returns {boolean}
 */
function isCacheAddressMatch(cache, config) {
  if (cache.cacheKey) {
    return cache.cacheKey === getCacheKey(config);
  }
  if (config.addressKey) {
    return cache.addressKey === config.addressKey;
  }
  return cache.street === config.street && cache.houseNumber === config.houseNumber;
}

/**
 * Calculates the exponential backoff delay for a retry attempt.
 * Formula: min(5 × 2^retryCount, 120) minutes in milliseconds.
 * Sequence: 5 → 10 → 20 → 40 → 80 → 120 (max) minutes.
 * @param {number} retryCount - Number of retries already attempted (0-based)
 * @returns {number} Delay in milliseconds
 */
function calculateRetryDelay(retryCount) {
  const minutes = Math.min(5 * Math.pow(2, retryCount), 120);
  return minutes * 60 * 1000;
}

/**
 * Returns the current month and the following month (handles Dec→Jan year rollover).
 * @param {Date} [now] - Reference date (defaults to current date)
 * @returns {{ year: number, month: number }[]} Array of two { year, month } objects (month is 1-based)
 */
function getMonthRange(now) {
  const date = now ?? new Date();
  const year = date.getFullYear();
  const month = date.getMonth() + 1; // 1-based

  const current = { year, month };
  const next = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };

  return [current, next];
}

/**
 * Removes invalid categories; falls back to all valid categories if result is empty.
 * @param {string[]} categories
 * @returns {string[]}
 */
function sanitizeCategories(categories) {
  const valid = Object.keys(CATEGORY_MAP);
  const filtered = (categories || []).filter((c) => valid.includes(c));
  return filtered.length > 0 ? filtered : valid;
}

/**
 * Loads and parses a JSON cache file. Returns null on any error.
 * @param {string} filePath - Absolute or relative path to the cache file
 * @returns {object|null}
 */
function loadCache(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Saves data as JSON to the given file path.
 * @param {string} filePath - Absolute or relative path to the cache file
 * @param {object} data - Data to serialize
 */
function saveCache(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data), "utf8");
}

/**
 * Loads an SVG icon file and returns its content as a string.
 * Returns null if the file cannot be read.
 * Results (including failures) are memoized for the process lifetime; the icons
 * ship with the module and never change at runtime. Restart to pick up new files.
 * @param {string} iconsDir - Absolute path to the icons directory
 * @param {string} svgFile - SVG filename (e.g. "HM.svg")
 * @returns {string|null}
 */
function loadSvgIcon(iconsDir, svgFile) {
  if (!svgFile) {
    return null;
  }
  const filePath = require("path").join(iconsDir, svgFile);
  if (svgIconCache.has(filePath)) {
    return svgIconCache.get(filePath);
  }
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    content = null;
  }
  svgIconCache.set(filePath, content);
  return content;
}

module.exports = {
  CATEGORY_MAP,
  getCacheKey,
  getCachedProviderDates,
  parsePickupDates,
  filterByCategories,
  sortByDate,
  filterPastDates,
  formatDate,
  getTodayISO,
  getRelativeLabel,
  getCategoryDisplay,
  validateConfig,
  isCacheValid,
  isCacheAddressMatch,
  calculateRetryDelay,
  getMonthRange,
  sanitizeCategories,
  loadCache,
  saveCache,
  loadSvgIcon,
};
