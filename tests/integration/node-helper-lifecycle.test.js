import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestableHelper } from "./helperHarness.js";

const CONFIG = {
  street: "Bergmannstr.",
  houseNumber: "12",
  updateInterval: 86400000,
  categories: ["HM"],
};

function calendarResponse(date) {
  const [yyyy, mm, dd] = date.split("-");
  return {
    json: async () => ({
      dates: { [date]: [{ category: "HM", serviceDate_actual: `${dd}.${mm}.${yyyy}` }] },
    }),
  };
}

const addressResponse = { json: async () => [{ value: "KEY" }] };

function rawDate(date) {
  return {
    date,
    category: "HM",
    categoryName: "Hausmüll",
    disposalCompany: "BSR",
    provider: "BSR",
  };
}

function dataNotifications(helper) {
  return helper.getSentNotifications().filter((n) => n.notification === "BSR_PICKUP_DATA");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("node_helper lifecycle", () => {
  it("keeps running when the cache cannot be written", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(addressResponse)
      .mockResolvedValueOnce(calendarResponse("2099-06-15"))
      .mockResolvedValueOnce({ json: async () => ({ dates: {} }) });
    const fsFn = {
      readFileSync: () => {
        throw new Error("no cache");
      },
      writeFileSync: () => {
        throw new Error("EROFS: read-only file system");
      },
    };
    const helper = createTestableHelper({ fetchFn, fsFn });

    await expect(helper.socketNotificationReceived("BSR_INIT_MODULE", CONFIG)).resolves.toBe(
      undefined
    );

    expect(dataNotifications(helper)).toHaveLength(1);
    expect(helper._lastScheduledUpdateInterval).toBe(CONFIG.updateInterval);
    expect(helper.isRetrying).toBe(false);
  });

  it("drops past dates from a still-valid cache and adds labels", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2099, 5, 15, 0, 30)); // 00:30 local — UTC is still the 14th
    const cache = {
      street: CONFIG.street,
      houseNumber: CONFIG.houseNumber,
      addressKey: "KEY",
      providerDates: [rawDate("2099-06-14"), rawDate("2099-06-15"), rawDate("2099-06-16")],
      lastFetchTimestamp: Date.now() - 1000,
    };
    const fetchFn = vi.fn();
    const helper = createTestableHelper({
      fetchFn,
      fsFn: { readFileSync: () => JSON.stringify(cache), writeFileSync: () => {} },
    });

    await helper.socketNotificationReceived("BSR_INIT_MODULE", CONFIG);

    expect(fetchFn).not.toHaveBeenCalled();
    expect(dataNotifications(helper)[0].payload.dates).toMatchObject([
      { date: "2099-06-15", label: "Heute", dateText: "Heute" },
      { date: "2099-06-16", label: "Morgen", dateText: "Morgen" },
    ]);
  });

  it("re-derives labels on BSR_REFRESH_DISPLAY without fetching", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2099, 5, 14, 12, 0));
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(addressResponse)
      .mockResolvedValueOnce(calendarResponse("2099-06-15"))
      .mockResolvedValueOnce(calendarResponse("2099-07-20"));
    const helper = createTestableHelper({ fetchFn });
    await helper.socketNotificationReceived("BSR_INIT_MODULE", CONFIG);
    expect(dataNotifications(helper)[0].payload.dates[0]).toMatchObject({ label: "Morgen" });

    vi.setSystemTime(new Date(2099, 5, 16, 0, 0, 5));
    helper.clearNotifications();
    await helper.socketNotificationReceived("BSR_REFRESH_DISPLAY");

    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(dataNotifications(helper)[0].payload.dates).toMatchObject([
      { date: "2099-07-20", label: null, dateText: "20.07.2099" },
    ]);
  });

  it("schedules a regular update after 'address not found', even during a retry cycle", async () => {
    const fetchFn = vi.fn().mockResolvedValue({ json: async () => [] });
    const helper = createTestableHelper({ fetchFn });
    helper.isRetrying = true;
    helper.retryCount = 3;

    await helper.socketNotificationReceived("BSR_INIT_MODULE", CONFIG);

    expect(helper.getSentNotifications()).toMatchObject([
      { notification: "BSR_ERROR", payload: { type: "ADDRESS_NOT_FOUND" } },
    ]);
    expect(helper.isRetrying).toBe(false);
    expect(helper._lastScheduledUpdateInterval).toBe(CONFIG.updateInterval);
  });

  it("turns unexpected errors into a retry instead of an unhandled rejection", async () => {
    const helper = createTestableHelper();
    helper.loadCache = () => {
      throw new Error("boom");
    };

    await expect(helper.socketNotificationReceived("BSR_INIT_MODULE", CONFIG)).resolves.toBe(
      undefined
    );

    expect(helper.isRetrying).toBe(true);
    expect(helper._lastScheduledRetryDelay).toBeGreaterThan(0);
    expect(helper.requestLock).toBe(false);
  });

  it("a retry timer that fires while a fetch runs is skipped, and the running fetch schedules next", async () => {
    vi.useFakeTimers();
    let resolveAddress;
    const fetchFn = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAddress = resolve;
          })
      )
      .mockResolvedValueOnce(calendarResponse("2099-06-15"))
      .mockResolvedValueOnce({ json: async () => ({ dates: {} }) });
    const helper = createTestableHelper({ fetchFn, realTimers: true });

    const running = helper.socketNotificationReceived("BSR_INIT_MODULE", CONFIG);
    helper.scheduleRetry(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    resolveAddress(addressResponse);
    await running;

    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(helper.updateTimer).not.toBeNull();
    clearTimeout(helper.updateTimer);
  });
});
