import { act } from "react";
import { createRoot } from "react-dom/client";

import { afterEach, expect, test, vi } from "vitest";

import CacheSettings from "@/pages/settings/cache-settings";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

test("search reuses the cache snapshot and deletion refreshes it", async () => {
  const listMediaCache = vi
    .fn()
    .mockResolvedValueOnce([
      { id: "a", title: "Ocean", created: 1, size: 10 },
      { id: "b", title: "River", created: 1, size: 20 },
    ])
    .mockResolvedValue([]);
  const removeMediaCache = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("electron", { listMediaCache, removeMediaCache, getMediaCacheDirectory: async () => "/cache" });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<CacheSettings />));
    expect(container.textContent).toContain("River");
    const input = container.querySelector<HTMLInputElement>('[placeholder="歌曲名称"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "ocean");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")!.requestSubmit();
    });
    expect(container.textContent).not.toContain("River");
    expect(container.textContent).toContain("Ocean");
    expect(listMediaCache).toHaveBeenCalledTimes(1);
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="选择 Ocean"]')!.click());
    await act(async () =>
      Array.from(container.querySelectorAll("button"))
        .find(el => el.textContent.startsWith("删除"))!
        .click(),
    );
    expect(container.textContent).not.toContain("Ocean");
    expect(removeMediaCache).toHaveBeenCalledWith(["a"]);
    expect(listMediaCache).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
