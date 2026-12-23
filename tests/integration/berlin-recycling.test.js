import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadHelper, requireFromNodeHelper } from "./helperHarness.js";

const { getCacheKey } = requireFromNodeHelper("./utils.js");

const VALID_CONFIG = {
  street: "Bergmannstr.",
  houseNumber: "12",
  dateFormat: "dd.MM.yyyy",
  maxEntries: 5,
  updateInterval: 86400000,
  categories: ["HM", "PP"],
  berlinRecycling: {
    enabled: true,
    usePortal: true,
  },
};

function bsrAddressResponse() {
  return [{ value: "10965_Bergmannstr._12", label: "Bergmannstr. 12, 10965 Berlin" }];
}

function bsrCalendarResponse(date = "2099-06-15") {
  const [yyyy, mm, dd] = date.split("-");
  return {
    dates: {
      [date]: [
        {
          category: "HM",
          serviceDay: "Montag",
          serviceDate_actual: `${dd}.${mm}.${yyyy}`,
          serviceDate_regular: `${dd}.${mm}.${yyyy}`,
          rhythm: "14-täglich",
          warningText: "",
          disposalComp: "BSR",
        },
      ],
    },
  };
}

function setupHelper({ executeApiCall, loadCache = () => null }) {
  const helper = loadHelper();
  const notifications = [];
  helper.sendSocketNotification = (notification, payload) => {
    notifications.push({ notification, payload });
  };
  helper.executeApiCall = executeApiCall;
  helper.loadCache = loadCache;
  helper.saveCache = vi.fn();
  helper.scheduleUpdate = vi.fn();
  helper.scheduleRetry = vi.fn();
  helper.start();
  return { helper, notifications };
}

describe("Berlin Recycling node_helper orchestration", () => {
  const originalUsername = process.env.BERLIN_RECYCLING_USERNAME;
  const originalPassword = process.env.BERLIN_RECYCLING_PASSWORD;

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env.BERLIN_RECYCLING_USERNAME = originalUsername;
    process.env.BERLIN_RECYCLING_PASSWORD = originalPassword;
    vi.restoreAllMocks();
  });

  it("keeps BSR output when Berlin Recycling portal credentials are missing", async () => {
    process.env.BERLIN_RECYCLING_USERNAME = "";
    process.env.BERLIN_RECYCLING_PASSWORD = "";
    const executeApiCall = vi
      .fn()
      .mockResolvedValueOnce(bsrAddressResponse())
      .mockResolvedValueOnce(bsrCalendarResponse("2099-06-15"))
      .mockResolvedValueOnce({ dates: {} });
    const { helper, notifications } = setupHelper({ executeApiCall });

    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    const data = notifications.find((n) => n.notification === "BSR_PICKUP_DATA")?.payload.dates;
    expect(executeApiCall).toHaveBeenCalledTimes(3);
    expect(notifications.some((n) => n.notification === "BSR_ERROR")).toBe(false);
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ category: "HM", disposalCompany: "BSR" });
    // Stale on purpose: a restart after adding credentials must fetch again.
    expect(helper.saveCache.mock.calls.at(-1)[0].lastFetchTimestamp).toBe(0);
  });

  it("keeps BSR output when Berlin Recycling fails", async () => {
    process.env.BERLIN_RECYCLING_USERNAME = "";
    process.env.BERLIN_RECYCLING_PASSWORD = "";
    const executeApiCall = vi
      .fn()
      .mockResolvedValueOnce(bsrAddressResponse())
      .mockResolvedValueOnce(bsrCalendarResponse("2099-06-15"))
      .mockResolvedValueOnce({ dates: {} })
      .mockRejectedValueOnce(new Error("BR down"));
    const { helper, notifications } = setupHelper({ executeApiCall });

    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    const data = notifications.find((n) => n.notification === "BSR_PICKUP_DATA")?.payload.dates;
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ category: "HM", disposalCompany: "BSR" });
    expect(notifications.some((n) => n.notification === "BSR_ERROR")).toBe(false);
  });

  it("keeps cached Berlin Recycling dates when the portal fetch fails", async () => {
    process.env.BERLIN_RECYCLING_USERNAME = "user";
    process.env.BERLIN_RECYCLING_PASSWORD = "pass";
    const cachedBerlinRecyclingDate = {
      date: "2099-06-10",
      category: "PP",
      categoryName: "Papier",
      color: "#1E88E5",
      icon: "fa-newspaper",
      disposalCompany: "Berlin Recycling",
      provider: "BERLIN_RECYCLING",
    };
    const cache = {
      cacheKey: getCacheKey(VALID_CONFIG),
      street: VALID_CONFIG.street,
      houseNumber: VALID_CONFIG.houseNumber,
      addressKey: "10965_Bergmannstr._12",
      providerDates: [cachedBerlinRecyclingDate],
      // Stale timestamp → cached data is shown, then a refresh runs
      lastFetchTimestamp: 0,
    };
    const executeApiCall = vi
      .fn()
      .mockResolvedValueOnce(bsrCalendarResponse("2099-06-15"))
      .mockResolvedValueOnce({ dates: {} })
      .mockRejectedValue(new Error("BR down"));
    const { helper, notifications } = setupHelper({ executeApiCall, loadCache: () => cache });

    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    const savedProviderDates = helper.saveCache.mock.calls.at(-1)[0].providerDates;
    expect(savedProviderDates).toContainEqual(cachedBerlinRecyclingDate);
    expect(savedProviderDates.some((d) => d.provider === "BSR")).toBe(true);

    const data = notifications.at(-1).payload.dates;
    expect(data.map((d) => d.category).sort()).toEqual(["HM", "PP"]);
    expect(notifications.some((n) => n.notification === "BSR_ERROR")).toBe(false);
  });

  it("writes detailed debug logs when debug config is enabled", async () => {
    process.env.BERLIN_RECYCLING_USERNAME = "";
    process.env.BERLIN_RECYCLING_PASSWORD = "";
    const executeApiCall = vi
      .fn()
      .mockResolvedValueOnce(bsrAddressResponse())
      .mockResolvedValueOnce(bsrCalendarResponse())
      .mockResolvedValueOnce({ dates: {} });
    const { helper } = setupHelper({ executeApiCall });

    await helper.socketNotificationReceived("BSR_INIT_MODULE", {
      ...VALID_CONFIG,
      debug: true,
    });

    const debugMessages = console.log.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(debugMessages).toContain("DEBUG Config accepted");
    expect(debugMessages).toContain("DEBUG Fetching BSR pickup dates");
    expect(debugMessages).toContain("DEBUG Merged and filtered");
  });

  it("re-filters raw cached provider dates for the current category config", async () => {
    const cache = {
      cacheKey: "placeholder",
      street: VALID_CONFIG.street,
      houseNumber: VALID_CONFIG.houseNumber,
      addressKey: "10965_Bergmannstr._12",
      providerDates: [
        {
          date: "2099-06-10",
          category: "PP",
          categoryName: "Papier",
          color: "#1E88E5",
          icon: "fa-newspaper",
          disposalCompany: "Berlin Recycling",
          provider: "BERLIN_RECYCLING",
        },
        {
          date: "2099-06-15",
          category: "HM",
          categoryName: "Hausmüll",
          color: "#808080",
          icon: "fa-trash",
          disposalCompany: "BSR",
          provider: "BSR",
        },
      ],
      lastFetchTimestamp: Date.now(),
    };
    cache.cacheKey = getCacheKey({ ...VALID_CONFIG, categories: ["PP"] });
    const executeApiCall = vi.fn();
    const { helper, notifications } = setupHelper({
      executeApiCall,
      loadCache: () => cache,
    });

    await helper.socketNotificationReceived("BSR_INIT_MODULE", {
      ...VALID_CONFIG,
      categories: ["PP"],
    });

    const data = notifications.find((n) => n.notification === "BSR_PICKUP_DATA")?.payload.dates;
    expect(executeApiCall).not.toHaveBeenCalled();
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ category: "PP", disposalCompany: "Berlin Recycling" });
  });
});
