import { describe, expect, it, vi } from "vitest";

import { confirmDismiss } from "@/components/hide-confirm";

describe("No button (UI-11)", () => {
  it("asks before removing for good, and does nothing if the admin says no", () => {
    const no = vi.fn((message: string) => message.length < 0);
    expect(confirmDismiss(no)).toBe(false);
    expect(no).toHaveBeenCalledOnce();
    expect(no.mock.calls[0][0]).toMatch(/for good/i);
    expect(no.mock.calls[0][0]).toMatch(/sold/i);
    expect(confirmDismiss(() => true)).toBe(true);
  });
});
