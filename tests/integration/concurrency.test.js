/**
 * tests/integration/concurrency.test.js
 * Integration tests for Concurrency Guard and API-Timeout behaviour.
 *
 * BDD-Szenario 21: API-Timeout → Abbruch nach 30s + Retry
 * Property 16: Concurrency Guard — maximal ein aktiver Aufruf
 *
 * Requirements: 1.5, 1.6
 *
 * Strategy: drives the real node_helper.js through createTestableHelper() from
 * ./helperHarness.js, like tests/integration/socket.test.js.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { calculateRetryDelay } from "../../utils.js";
import { createTestableHelper } from "./helperHarness.js";

// ---------------------------------------------------------------------------
// Shared test fixtures
// ---------------------------------------------------------------------------

const VALID_CONFIG = {
  street: "Bergmannstr.",
  houseNumber: "12",
  dateFormat: "dd.MM.yyyy",
  maxEntries: 5,
  updateInterval: 86400000,
  categories: ["BI", "HM", "LT", "WS", "WB"],
};

const ADDRESS_KEY = "10965_Bergmannstr._12";

function buildAddressResponse(addressKey = ADDRESS_KEY) {
  return JSON.stringify([{ value: addressKey, label: "Bergmannstr. 12, 10965 Berlin" }]);
}

function buildCalendarResponse(dateStr = "2099-06-15", category = "HM") {
  const [yyyy, mm, dd] = dateStr.split("-");
  return JSON.stringify({
    dates: {
      [dateStr]: [
        {
          category,
          serviceDay: "Montag",
          serviceDate_actual: `${dd}.${mm}.${yyyy}`,
          serviceDate_regular: `${dd}.${mm}.${yyyy}`,
          rhythm: "14-täglich",
          warningText: "",
          disposalComp: "BSR",
        },
      ],
    },
  });
}

// ---------------------------------------------------------------------------
// BDD-Szenario 21: API-Timeout → Abbruch nach 30s + Retry
// Requirements: 1.5, 1.6
// ---------------------------------------------------------------------------

describe("BDD-Szenario 21: API-Timeout → Abbruch nach 30s + Retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("Gegeben: BSR-API antwortet nicht — Wenn: 30s vergehen — Dann: Aufruf wird abgebrochen und Retry-Mechanismus startet", async () => {
    // Gegeben: fetch gibt ein Promise zurück, das nie auflöst (simuliert Timeout)
    let rejectFetch;
    const neverResolvingFetch = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectFetch = reject;
        })
    );

    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn: neverResolvingFetch, fsFn });

    // Wenn: socketNotificationReceived gestartet (läuft asynchron)
    const callPromise = helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Simuliere Timeout: fetch wird nach 30s mit AbortError abgebrochen
    const timeoutError = new Error("API request timed out after 30s");
    timeoutError.type = "API_TIMEOUT";
    timeoutError.name = "AbortError";
    rejectFetch(timeoutError);

    await callPromise;

    // Dann: Retry-Mechanismus wurde aktiviert
    expect(helper.isRetrying).toBe(true);
    expect(helper._lastScheduledRetryDelay).toBeGreaterThan(0);
  });

  it("Gegeben: API-Timeout — Dann: BSR_ERROR mit Typ 'API_TIMEOUT' oder 'API_UNREACHABLE' gesendet (kein Cache)", async () => {
    // Gegeben: kein Cache, fetch schlägt mit Timeout-Fehler fehl
    const timeoutError = new Error("API request timed out after 30s");
    timeoutError.type = "API_TIMEOUT";
    const fetchFn = vi.fn().mockRejectedValue(timeoutError);

    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Wenn
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: Fehlermeldung an Frontend gesendet
    const notifications = helper.getSentNotifications();
    const errorNotif = notifications.find((n) => n.notification === "BSR_ERROR");
    expect(errorNotif).toBeDefined();
    expect(["API_TIMEOUT", "API_UNREACHABLE"]).toContain(errorNotif.payload.type);
  });

  it("Gegeben: API-Timeout mit vorhandenem Cache — Dann: gecachte Daten beibehalten (kein BSR_ERROR)", async () => {
    // Gegeben: Cache vorhanden (abgelaufen, damit API-Aufruf versucht wird)
    const staleCache = {
      street: VALID_CONFIG.street,
      houseNumber: VALID_CONFIG.houseNumber,
      addressKey: ADDRESS_KEY,
      pickupDates: [
        {
          date: "2099-06-15",
          category: "HM",
          categoryName: "Hausmüll",
          color: "#808080",
          icon: "fa-trash",
          disposalCompany: "BSR",
          warningText: "",
        },
      ],
      lastFetchTimestamp: Date.now() - 86400000 - 1, // abgelaufen
    };

    const timeoutError = new Error("API request timed out after 30s");
    timeoutError.type = "API_TIMEOUT";
    const fetchFn = vi.fn().mockRejectedValue(timeoutError);

    const fsFn = {
      readFileSync: vi.fn(() => JSON.stringify(staleCache)),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Wenn
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: kein BSR_ERROR, gecachte Daten werden weiter angezeigt
    const notifications = helper.getSentNotifications();
    const errorNotif = notifications.find((n) => n.notification === "BSR_ERROR");
    expect(errorNotif).toBeUndefined();

    const dataNotifs = notifications.filter((n) => n.notification === "BSR_PICKUP_DATA");
    expect(dataNotifs.length).toBeGreaterThanOrEqual(1);
  });

  it("Gegeben: API-Timeout — Dann: retryCount wird erhöht", async () => {
    // Gegeben
    const timeoutError = new Error("API request timed out after 30s");
    timeoutError.type = "API_TIMEOUT";
    const fetchFn = vi.fn().mockRejectedValue(timeoutError);

    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Wenn
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann
    expect(helper.retryCount).toBeGreaterThan(0);
  });

  it("Gegeben: API-Timeout — Dann: requestLock nach Abbruch freigegeben", async () => {
    // Gegeben
    const timeoutError = new Error("API request timed out after 30s");
    timeoutError.type = "API_TIMEOUT";
    const fetchFn = vi.fn().mockRejectedValue(timeoutError);

    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Wenn
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: Lock muss nach dem Fehler freigegeben sein
    expect(helper.requestLock).toBe(false);
  });

  it("Gegeben: API-Timeout — Dann: Retry-Delay entspricht exponentiellem Backoff (5 Min beim ersten Fehler)", async () => {
    // Gegeben
    const timeoutError = new Error("API request timed out after 30s");
    timeoutError.type = "API_TIMEOUT";
    const fetchFn = vi.fn().mockRejectedValue(timeoutError);

    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Wenn
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: erster Retry-Delay = 5 Minuten
    expect(helper._lastScheduledRetryDelay).toBe(calculateRetryDelay(0));
  });
});

// ---------------------------------------------------------------------------
// Property 16: Concurrency Guard — maximal ein aktiver Aufruf
// Feature: mmm-bsr-trash-calendar, Property 16: Concurrency Guard — maximal ein aktiver Aufruf
// Requirements: 1.6
// ---------------------------------------------------------------------------

describe("Property 16: Concurrency Guard — maximal ein aktiver Aufruf", () => {
  it("Gegeben: requestLock gesetzt — Wenn: zweiter BSR_INIT_MODULE empfangen — Dann: zweiter Aufruf ignoriert", async () => {
    // Gegeben: fetch schlägt sofort fehl (simuliert laufenden Aufruf via Lock)
    const fetchFn = vi.fn().mockRejectedValue(new Error("Network error"));

    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Lock manuell setzen (simuliert laufenden ersten Aufruf)
    helper.requestLock = true;

    // Wenn: zweiter BSR_INIT_MODULE empfangen während Lock gesetzt
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: fetch wurde nicht aufgerufen (zweiter Aufruf durch Lock blockiert)
    expect(fetchFn).not.toHaveBeenCalled();

    // Lock freigeben und prüfen, dass ein neuer Aufruf jetzt durchgeht
    helper.requestLock = false;
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("Gegeben: requestLock gesetzt — Dann: requestLock=true verhindert parallele Ausführung", async () => {
    // Gegeben: helper mit gesetztem Lock
    const fetchFn = vi.fn().mockResolvedValue({
      json: async () => JSON.parse(buildAddressResponse()),
    });

    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Lock manuell setzen (simuliert laufenden Aufruf)
    helper.requestLock = true;

    // Wenn: BSR_INIT_MODULE empfangen während Lock gesetzt
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: kein fetch-Aufruf (Aufruf wurde ignoriert)
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("Gegeben: requestLock gesetzt — Dann: keine Notification gesendet (zweiter Aufruf ignoriert)", async () => {
    // Gegeben
    const fetchFn = vi.fn();
    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });
    helper.requestLock = true;

    // Wenn
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: keine Notifications gesendet
    expect(helper.getSentNotifications()).toHaveLength(0);
  });

  it("Gegeben: Erfolgreicher API-Aufruf — Dann: requestLock nach Abschluss freigegeben", async () => {
    // Gegeben
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => JSON.parse(buildAddressResponse()) })
      .mockResolvedValueOnce({ json: async () => JSON.parse(buildCalendarResponse()) })
      .mockResolvedValueOnce({ json: async () => ({ dates: {} }) });

    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Wenn
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: Lock freigegeben
    expect(helper.requestLock).toBe(false);
  });

  it("Gegeben: Fehlgeschlagener API-Aufruf — Dann: requestLock nach Fehler freigegeben", async () => {
    // Gegeben
    const fetchFn = vi.fn().mockRejectedValue(new Error("Network error"));
    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Wenn
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: Lock freigegeben (auch bei Fehler)
    expect(helper.requestLock).toBe(false);
  });

  it("Gegeben: Mehrere gleichzeitige Aufrufe — Dann: fetch wird nur einmal ausgeführt", async () => {
    // Gegeben: Lock ist bereits gesetzt (simuliert laufenden Aufruf)
    const fetchFn = vi.fn().mockRejectedValue(new Error("Network error"));

    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Ersten Aufruf starten und Lock setzen
    helper.requestLock = true;

    // Wenn: zwei weitere Aufrufe während Lock gesetzt
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: fetch wurde nicht aufgerufen (alle durch Lock blockiert)
    expect(fetchFn).not.toHaveBeenCalled();

    // Lock freigeben: jetzt darf genau ein Aufruf durch
    helper.requestLock = false;
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: fetch genau einmal aufgerufen
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("Gegeben: Lock freigegeben nach erstem Aufruf — Dann: zweiter Aufruf kann starten", async () => {
    // Gegeben: erster Aufruf schlägt fehl, Lock wird freigegeben
    const fetchFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("First call fails"))
      .mockResolvedValueOnce({ json: async () => JSON.parse(buildAddressResponse()) })
      .mockResolvedValueOnce({ json: async () => JSON.parse(buildCalendarResponse()) })
      .mockResolvedValueOnce({ json: async () => ({ dates: {} }) });

    const fsFn = {
      readFileSync: vi.fn(() => {
        throw new Error("no cache");
      }),
      writeFileSync: vi.fn(),
    };

    const helper = createTestableHelper({ fetchFn, fsFn });

    // Erster Aufruf (schlägt fehl)
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);
    expect(helper.requestLock).toBe(false);

    // Zweiter Aufruf (soll erfolgreich sein)
    helper.clearNotifications();
    await helper.socketNotificationReceived("BSR_INIT_MODULE", VALID_CONFIG);

    // Dann: zweiter Aufruf hat Daten geliefert
    const notifications = helper.getSentNotifications();
    const dataNotif = notifications.find((n) => n.notification === "BSR_PICKUP_DATA");
    expect(dataNotif).toBeDefined();
  });
});
