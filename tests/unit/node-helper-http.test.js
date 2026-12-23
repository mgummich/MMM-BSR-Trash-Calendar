import { describe, expect, it, vi } from "vitest";
import { loadHelper } from "../integration/helperHarness.js";

function redirectResponse() {
  return new Response("", { status: 302, statusText: "Found" });
}

describe("node_helper executeApiCall", () => {
  it("rejects redirect HTTP statuses by default", async () => {
    const helper = loadHelper({ fetchFn: vi.fn().mockResolvedValue(redirectResponse()) });

    await expect(helper.executeApiCall("https://example.test/redirect")).rejects.toThrow(
      "HTTP 302: Found"
    );
  });

  it("allows redirect HTTP statuses when requested", async () => {
    const helper = loadHelper({ fetchFn: vi.fn().mockResolvedValue(redirectResponse()) });

    await expect(
      helper.executeApiCall("https://example.test/redirect", {
        allowRedirectStatus: true,
        responseType: "text",
      })
    ).resolves.toBe("");
  });

  it("returns every Set-Cookie header in the envelope", async () => {
    const headers = new Headers();
    headers.append("Set-Cookie", "a=1; Path=/");
    headers.append("Set-Cookie", "b=2; HttpOnly");
    const fetchFn = vi.fn().mockResolvedValue(new Response("ok", { headers }));
    const helper = loadHelper({ fetchFn });

    const result = await helper.executeApiCall("https://example.test/", {
      includeHeaders: true,
      responseType: "text",
    });

    expect(result).toMatchObject({ body: "ok", cookies: ["a=1; Path=/", "b=2; HttpOnly"] });
  });

  it("turns an aborted request into an API_TIMEOUT error", async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        })
    );
    const helper = loadHelper({ fetchFn });

    const call = helper.executeApiCall("https://example.test/slow");
    const assertion = expect(call).rejects.toMatchObject({ type: "API_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(30000);
    await assertion;
    vi.useRealTimers();
  });
});
