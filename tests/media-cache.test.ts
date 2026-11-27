// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test, vi } from "vitest";

type Handler = (...args: any[]) => Promise<any>;

const mock = vi.hoisted(() => ({
  root: "",
  fetch: vi.fn(),
  handlers: new Map<string, Handler>(),
  handle: vi.fn(),
  entries: {} as Record<string, unknown>,
}));
vi.mock("electron", () => ({
  app: { getPath: () => mock.root },
  net: { fetch: mock.fetch },
  protocol: { handle: mock.handle },
}));
vi.mock("electron-store", () => ({
  default: class {
    get() {
      return mock.entries;
    }
    set() {}
  },
}));
vi.mock("../electron/security/ipc", () => ({
  handleTrustedIpc: (name: string, handler: Handler) => mock.handlers.set(name, handler),
}));
import { installMediaCache } from "../electron/media-cache";

afterAll(async () => {
  if (mock.root) await rm(mock.root, { recursive: true, force: true });
});
test("部分播放按实际分块计量，命中缓存免下载，按歌曲删除", async () => {
  mock.root = await mkdtemp(path.join(tmpdir(), "lili-cache-"));
  installMediaCache();
  const serve = mock.handle.mock.calls[0][1];
  const block = 1024 * 1024;
  mock.fetch.mockImplementation(async (_url, options) => {
    const start = Number(/^bytes=(\d+)/.exec(options.headers.Range)![1]);
    return new Response(new Uint8Array(block).fill(start ? 2 : 1), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${start + block - 1}/${block * 3}` },
    });
  });
  const read = async (song: string, start: number, end: number) => {
    const url =
      "lili-audio://media/?" +
      new URLSearchParams({ title: song, url: "https://example.mcdn.bilivideo.cn:8082/" + song });
    const res = await serve(new Request(url, { headers: { range: `bytes=${start}-${end}` } }));
    expect(res.status).toBe(206);
    return new Uint8Array(await res.arrayBuffer());
  };
  expect([...(await read("A", block - 1, block))]).toEqual([1, 2]);
  await read("A", 0, 1);
  expect(mock.fetch).toHaveBeenCalledTimes(2);
  await read("B", 0, 1);
  const list = mock.handlers.get("media-cache:list")!;
  const rows = await list();
  expect(rows).toHaveLength(2);
  const a = rows.find((row: MediaCacheRow) => row.title === "A");
  expect(a.size).toBe(2 * block);
  await mock.handlers.get("media-cache:remove")!(null, [a.id]);
  expect(await list()).toMatchObject([{ title: "B", size: block }]);
});

test("only the MCDN service may use port 8082", async () => {
  const { isCacheableAudioUrl } = await import("../shared/media-cache-url");
  expect(isCacheableAudioUrl("https://audio.bilivideo.com/test")).toBe(true);
  expect(isCacheableAudioUrl("https://node.mcdn.bilivideo.cn:8082/test")).toBe(true);
  expect(isCacheableAudioUrl("https://audio.bilivideo.com:8082/test")).toBe(false);
  expect(isCacheableAudioUrl("https://node.mcdn.bilivideo.cn:8083/test")).toBe(false);
});
