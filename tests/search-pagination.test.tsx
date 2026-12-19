import { act } from "react";
import { createRoot } from "react-dom/client";

import { expect, test, vi } from "vitest";

import SearchVideo from "@/pages/search/video-list";

const { fetchPage } = vi.hoisted(() => ({ fetchPage: vi.fn() }));
vi.mock("@/service/web-interface-search-type", () => ({ getWebInterfaceWbiSearchType: fetchPage }));
vi.mock("@/adapters/track/search", () => ({ adaptSearchVideoToTrack: (track: unknown) => track }));
vi.mock("@/pages/search/video-list/search-header", () => ({ default: () => null }));
vi.mock("@/pages/search/video-list/grid-list", () => ({
  default: ({ onLoadMore, loading }: { onLoadMore: () => void; loading: boolean }) => (
    <button disabled={loading} onClick={onLoadMore}>
      下一页
    </button>
  ),
}));

test("changing sort while page two is pending allows pagination of the new results", async () => {
  const page = { data: { result: [{ id: "1" }], numResults: 3 } };
  let finish!: (value: typeof page) => void;
  fetchPage
    .mockResolvedValue(page)
    .mockResolvedValueOnce(page)
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    );
  const props = {
    keyword: "music",
    getScrollElement: () => null,
    musicOnly: false,
    mode: "card" as const,
    onOrderChange: vi.fn(),
    onMusicOnlyChange: vi.fn(),
    onModeChange: vi.fn(),
    onLocalSearch: vi.fn(),
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SearchVideo {...props} order="totalrank" />));
    await act(async () => container.querySelector("button")!.click());
    await act(async () => root.render(<SearchVideo {...props} order="click" />));
    await act(async () => finish(page));
    await act(async () => container.querySelector("button")!.click());
    expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ order: "click", page: 2 }));
  } finally {
    await act(async () => root.unmount());
  }
});
