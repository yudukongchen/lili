// @vitest-environment node
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";

import { DownloadCore } from "../electron/ipc/download/download-core";

vi.mock("electron", () => ({ app: { getPath: () => tmpdir() } }));
vi.mock("electron-log", () => ({ default: {} }));
vi.mock("../electron/store", () => ({ appSettingsStore: { get: () => undefined } }));
vi.mock("../electron/ipc/download/ffmpeg-processor", () => ({}));
vi.mock("../electron/ipc/api/audio-stream-url", () => ({}));
vi.mock("../electron/ipc/api/dash-url", () => ({}));
vi.mock("../electron/utils", () => ({}));
vi.mock("../electron/ipc/download/utils", () => ({}));
vi.mock("../electron/network/user-agent", () => ({ UserAgent: "test" }));

test.each(["partial", "full", "wrong range", "short"])("validates resumed download: %s", async mode => {
  const data = Buffer.from("abcdef");
  const server = createServer((req, res) => {
    if (mode === "full") {
      res.end(data);
      return;
    }
    const [from, to] = req.headers.range!.slice(6).split("-").map(Number);
    res.writeHead(206, { "Content-Range": "bytes " + (mode === "wrong range" ? 0 : from) + "-" + to + "/6" });
    res.end(data.subarray(from, mode === "short" ? to : to + 1));
  });
  const dir = await mkdtemp(path.join(tmpdir(), "lili-range-test-"));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing port");
    const core = new DownloadCore({
      id: "test",
      title: "test",
      outputFileType: "audio",
      status: "waiting",
      tempDir: dir,
    });
    core.audioUrl = "http://127.0.0.1:" + address.port;
    core.totalBytes = core.audioTotalBytes = data.length;
    core.chunks = [0, 3].map(start => ({ type: "audio", name: String(start), start, end: start + 2, done: false }));
    await writeFile(path.join(dir, "0"), data.subarray(0, 1));
    if (mode === "wrong range" || mode === "short") {
      await expect(core["downloadChunks"]()).rejects.toThrow();
    } else {
      await core["downloadChunks"]();
      const files = await Promise.all(core.chunks.map(chunk => readFile(path.join(dir, chunk.name))));
      expect(Buffer.concat(files)).toEqual(data);
      expect(core.downloadedBytes).toBe(data.length);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
