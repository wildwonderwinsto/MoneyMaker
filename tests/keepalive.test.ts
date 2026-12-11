import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startKeepAlive } from "@/lib/keepalive";

describe("keepalive", () => {
  const saved = { url: process.env.RENDER_EXTERNAL_URL, off: process.env.KEEPALIVE };
  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.RENDER_EXTERNAL_URL;
    delete process.env.KEEPALIVE;
  });
  afterEach(() => {
    vi.useRealTimers();
    process.env.RENDER_EXTERNAL_URL = saved.url;
    process.env.KEEPALIVE = saved.off;
    if (saved.url === undefined) delete process.env.RENDER_EXTERNAL_URL;
    if (saved.off === undefined) delete process.env.KEEPALIVE;
  });

  it("does nothing off Render (no public URL)", () => {
    const fetchFn = vi.fn();
    expect(startKeepAlive({ fetchFn, log: () => {} })).toBeNull();
    vi.advanceTimersByTime(60 * 60_000);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("pings its own public health URL well inside Render's 15-minute idle window", async () => {
    process.env.RENDER_EXTERNAL_URL = "https://app.example.com/";
    const fetchFn = vi.fn(async (_url: string) => new Response("{}", { status: 200 }));
    const stop = startKeepAlive({ fetchFn: fetchFn as unknown as typeof fetch, log: () => {} });
    expect(stop).not.toBeNull();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(fetchFn.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(fetchFn.mock.calls[0]![0]).toBe("https://app.example.com/api/health");
    stop!();
    const calls = fetchFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(fetchFn.mock.calls.length).toBe(calls);
  });

  it("keeps pinging after a failure", async () => {
    const fetchFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const log = vi.fn();
    const stop = startKeepAlive({
      url: "https://app.example.com",
      intervalMs: 1_000,
      fetchFn,
      log,
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("network down"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("ok again"));
    stop!();
  });

  it("can be turned off with KEEPALIVE=off", () => {
    process.env.KEEPALIVE = "off";
    expect(startKeepAlive({ url: "https://app.example.com", log: () => {} })).toBeNull();
  });
});
