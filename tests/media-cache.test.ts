// @vitest-environment node
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test, vi } from "vitest";

type Handler = (...args: any[]) => Promise<any>;

const mock = vi.hoisted(() => ({
  root: "",
  configuredRoot: undefined as string | undefined,
  choose: vi.fn(),
  fetch: vi.fn(),
  handlers: new Map<string, Handler>(),
  handle: vi.fn(),
  entries: {} as Record<string, unknown>,
}));
vi.mock("electron", () => ({
  dialog: { showOpenDialog: mock.choose },
  app: { getPath: () => mock.root },
  net: { fetch: mock.fetch },
  protocol: { handle: mock.handle },
}));
vi.mock("electron-store", () => ({
  default: class {
    get(key: string) {
      return key === "entries" ? mock.entries : mock.configuredRoot;
    }
    set(key: string, value: string) {
      if (key === "root") mock.configuredRoot = value;
    }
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

test("更换 CDN 后复用同一音轨的分块，不同分 P、音质和编码独立缓存", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "lili-cache-replay-"));
  const previousRoot = mock.root;
  try {
    mock.root = root;
    mock.entries = {};
    mock.fetch.mockReset();
    mock.fetch.mockImplementation(
      async () =>
        new Response(new Uint8Array([1, 2]), {
          status: 206,
          headers: { "content-range": "bytes 0-1/2" },
        }),
    );
    installMediaCache();

    const read = async (url: string, cid: number, quality: number, codec: string) => {
      const query = new URLSearchParams({
        url,
        title: "同名歌曲",
        track: String(cid),
        representation: JSON.stringify(["dash", String(cid), quality, codec, 128000]),
      });
      const serve = mock.handle.mock.lastCall![1];
      const response = await serve(new Request("lili-audio://media/?" + query));
      expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2]);
    };
    const original = "https://a.bilivideo.com/one.m4s?deadline=1";
    const mirror = "https://b.mcdn.bilivideo.cn:8082/other/path?deadline=2";
    await read(original, 1, 30280, "aac");
    installMediaCache();
    await read(mirror, 1, 30280, "aac");
    expect(mock.fetch).toHaveBeenCalledTimes(1);
    await read(mirror, 2, 30280, "aac");
    await read(mirror, 1, 30216, "aac");
    await read(mirror, 1, 30280, "flac");
    expect(mock.fetch).toHaveBeenCalledTimes(4);
    expect(await mock.handlers.get("media-cache:list")!()).toHaveLength(4);
  } finally {
    mock.root = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});

test("切换目录后旧分块可读，新缓存写入所选目录，重启后保留选择", async () => {
  const target = await mkdtemp(path.join(tmpdir(), "lili-cache-target-"));
  const original = await mkdtemp(path.join(tmpdir(), "lili-cache-origin-"));
  const previousRoot = mock.root;
  try {
    mock.root = original;
    mock.entries = {};
    mock.fetch.mockReset().mockImplementation(
      async () =>
        new Response("a", {
          status: 206,
          headers: { "content-range": "bytes 0-0/1" },
        }),
    );
    installMediaCache();
    const read = async (song: string) => {
      const request = new Request(
        "lili-audio://media/?" + new URLSearchParams({ url: "https://example.bilivideo.com/" + song, title: song }),
      );
      expect(await (await mock.handle.mock.lastCall![1](request)).text()).toBe("a");
    };
    await read("old");
    const choose = mock.handlers.get("media-cache:choose-directory")!;
    mock.choose.mockResolvedValueOnce({ canceled: true }).mockResolvedValueOnce({ filePaths: [target] });
    expect(await choose()).toBe(path.join(original, "audio-cache"));
    expect(await choose()).toBe(target);
    installMediaCache();
    expect(await mock.handlers.get("media-cache:directory")!()).toBe(target);
    await read("old");
    await read("new");
    expect(mock.fetch).toHaveBeenCalledTimes(2);
    expect(await readdir(target)).toHaveLength(1);
    const rows = await mock.handlers.get("media-cache:list")!();
    expect(rows).toHaveLength(2);
    await mock.handlers.get("media-cache:remove")!(
      null,
      rows.map((row: MediaCacheRow) => row.id),
    );
    expect(await readdir(target)).toEqual([]);
    expect(await readdir(path.join(original, "audio-cache"))).toEqual([]);
  } finally {
    mock.root = previousRoot;
    mock.configuredRoot = undefined;
    await Promise.all([original, target].map(dir => rm(dir, { recursive: true, force: true })));
  }
});

test.each(["连接失败", "响应体停滞"])(
  "播放中段%s时切换同一分块，后续沿用备用线路",
  async failure => {
    const original = mock.root;
    mock.root = await mkdtemp(path.join(tmpdir(), "lili-cache-mirror-"));
    try {
      mock.entries = {};
      installMediaCache();
      const block = 1024 * 1024;
      const primary = "https://node.mcdn.bilivideo.cn:8082/audio";
      const backup = "https://audio.bilivideo.com/mirror";
      const calls: Array<[string, number]> = [];
      mock.fetch.mockReset().mockImplementation(async (url, options) => {
        const start = Number(/^bytes=(\d+)/.exec(options.headers.Range)![1]);
        calls.push([url, start]);
        const headers = { "content-range": `bytes ${start}-${start + block - 1}/${3 * block}` };
        if (url === primary && start === block) {
          if (failure === "连接失败") throw new Error("连接失败");
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([99]));
              options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
            },
          });
          return new Response(body, { status: 206, headers });
        }
        return new Response(new Uint8Array(block).fill(start / block + 1), { status: 206, headers });
      });
      const query = new URLSearchParams({ url: primary });
      query.append("backup", "https://untrusted.invalid/audio");
      query.append("backup", backup);
      const req = new Request("lili-audio://media/?" + query);
      const serve = mock.handle.mock.lastCall![1];
      const bytes = new Uint8Array(await (await serve(req)).arrayBuffer());
      expect(bytes.length).toBe(block * 3);
      expect([bytes[0], bytes[block], bytes[2 * block]]).toEqual([1, 2, 3]);
      expect(calls).toEqual([
        [primary, 0],
        [primary, block],
        [backup, block],
        [backup, 2 * block],
      ]);
      await (await serve(req)).arrayBuffer();
      expect(calls).toHaveLength(4);
    } finally {
      const root = mock.root;
      mock.root = original;
      await rm(root, { recursive: true, force: true });
    }
  },
  15000,
);
