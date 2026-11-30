import { app, dialog, net, protocol } from "electron";
import Store from "electron-store";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { isCacheableAudioUrl } from "../shared/media-cache-url";
import { channel } from "./ipc/channel";
import { UserAgent } from "./network/user-agent";
import { handleTrustedIpc } from "./security/ipc";

const BLOCK = 1024 * 1024;
interface Entry {
  id: string;
  root?: string;
  title: string;
  created: number;
  total: number;
  mime: string;
}

export function installMediaCache() {
  const root = path.join(app.getPath("userData"), "audio-cache");
  const catalog = new Store<{ entries: Record<string, Entry>; root?: string }>({
    name: "audio-cache-index",
    defaults: { entries: {} },
  });
  let activeRoot = catalog.get("root") ?? root;
  handleTrustedIpc(channel.mediaCache.directory, () => activeRoot);
  handleTrustedIpc(channel.mediaCache.chooseDirectory, async () => {
    const selection = await dialog.showOpenDialog({
      title: "选择播放缓存目录",
      defaultPath: activeRoot,
      properties: ["openDirectory", "createDirectory"],
    });
    if (selection.canceled || !selection.filePaths[0]) return activeRoot;
    const target = selection.filePaths[0];
    const probe = await mkdtemp(path.join(target, ".lili-write-test-"));
    await rmdir(probe);
    catalog.set("root", target);
    activeRoot = target;
    return activeRoot;
  });
  const entries = catalog.get("entries");
  const persist = () => catalog.set("entries", entries);
  const directory = (entry: Entry) => {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(entry.id)) throw new Error("缓存索引损坏");
    return path.join(entry.root ?? root, entry.id);
  };
  const removing = new Set<string>();
  const writing = new Map<string, Set<Promise<void>>>();

  handleTrustedIpc(channel.mediaCache.list, async () => {
    const rows = await Promise.all(
      Object.values(entries).map(async entry => {
        const dir = directory(entry);
        const files = await readdir(dir).catch((err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return [];
          throw err;
        });
        const sizes = await Promise.all(
          files
            .filter(name => /^\d+$/.test(name))
            .map(
              async name =>
                (
                  await stat(path.join(dir, name)).catch((err: NodeJS.ErrnoException) => {
                    if (err.code === "ENOENT") return null;
                    throw err;
                  })
                )?.size ?? 0,
            ),
        );
        return { id: entry.id, title: entry.title, created: entry.created, size: sizes.reduce((a, b) => a + b, 0) };
      }),
    );
    return rows.filter(row => row.size > 0).sort((a, b) => b.created - a.created);
  });
  handleTrustedIpc(channel.mediaCache.remove, async (_, ids: unknown) => {
    if (!Array.isArray(ids) || !ids.every(id => typeof id === "string")) throw new Error("无效的缓存选择");
    for (const [key, entry] of Object.entries(entries)) {
      if (!ids.includes(entry.id)) continue;
      removing.add(entry.id);
      try {
        await Promise.all(writing.get(entry.id) ?? []);
        await rm(directory(entry), { recursive: true, force: true });
        if (entries[key] === entry) delete entries[key];
        persist();
      } finally {
        removing.delete(entry.id);
      }
    }
  });

  protocol.handle("lili-audio", async req => {
    const params = new URL(req.url).searchParams;
    const source = params.get("url") ?? "";
    if (req.method !== "GET" || !isCacheableAudioUrl(source)) return new Response(null, { status: 403 });
    const remote = new URL(source);
    const range = req.headers.get("range");
    const match = range && /^bytes=(\d+)-(\d*)$/.exec(range);
    const sources = [...new Set([source, ...params.getAll("backup").filter(isCacheableAudioUrl)])];
    let preferred = 0;
    const fetchRange = (value: string | null, url = source, signal = req.signal) =>
      net.fetch(url, {
        referrer: "https://www.bilibili.com/",
        headers: {
          Referer: "https://www.bilibili.com/",
          Origin: "https://www.bilibili.com",
          "User-Agent": UserAgent,
          ...(value ? { Range: value } : {}),
        },
        cache: "no-store",
        credentials: "omit",
        signal,
        redirect: "error",
      });
    if (range && !match) return fetchRange(range);
    const start = Number(match?.[1] || 0);
    const representation = params.get("representation");
    const key = createHash("sha256")
      .update(
        representation
          ? "track-v2\n" + representation
          : remote.origin + remote.pathname + "\n" + (params.get("track") || remote.search),
      )
      .digest("hex");
    let entry: Entry | undefined = entries[key];
    const firstIndex = Math.floor(start / BLOCK);
    async function readRange(from: number, url: string, signal: AbortSignal) {
      const response = await fetchRange(`bytes=${from}-${from + BLOCK - 1}`, url, signal);
      const span = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get("content-range") ?? "");
      if (
        response.status !== 206 ||
        !span ||
        Number(span[1]) !== from ||
        (entry && entry.total !== Number(span[3])) ||
        Number(span[2]) !== Math.min(from + BLOCK - 1, Number(span[3]) - 1)
      ) {
        await response.body?.cancel();
        throw new Error("不支持分块读取");
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length !== Number(span[2]) - from + 1) throw new Error("音频分块不完整");
      return { bytes, total: Number(span[3]), mime: response.headers.get("content-type") || "audio/mp4" };
    }
    async function downloadBlock(from: number) {
      for (let offset = 0; offset < sources.length; offset++) {
        req.signal.throwIfAborted();
        const candidate = (preferred + offset) % sources.length;
        // Bound both connection and body time while another mirror is available.
        const signal =
          offset + 1 < sources.length ? AbortSignal.any([req.signal, AbortSignal.timeout(6000)]) : req.signal;
        try {
          const block = await readRange(from, sources[candidate], signal);
          preferred = candidate;
          return block;
        } catch (error) {
          if (req.signal.aborted || offset + 1 === sources.length) throw error;
        }
      }
      throw new Error("没有可用的音频线路");
    }
    async function getBlock(index: number): Promise<Buffer> {
      if (entry && entries[key] === entry) {
        try {
          return await readFile(path.join(directory(entry), String(index)));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
      const { bytes, total, mime } = await downloadBlock(index * BLOCK);
      if (!entry) {
        entry = entries[key] ?? {
          id: randomUUID(),
          root: activeRoot,
          title: params.get("title")?.slice(0, 512) || "未知歌曲",
          created: Date.now(),
          total,
          mime,
        };
        if (!entries[key]) {
          entries[key] = entry;
          persist();
        }
      }
      if (entries[key] === entry && !removing.has(entry.id)) {
        const dir = directory(entry);
        const tmp = path.join(dir, randomUUID() + ".tmp");
        const pending = writing.get(entry.id) ?? new Set<Promise<void>>();
        writing.set(entry.id, pending);
        const write = (async () => {
          try {
            await mkdir(dir, { recursive: true });
            await writeFile(tmp, bytes);
            if (entries[key] === entry) await rename(tmp, path.join(dir, String(index)));
          } catch {
            /* Playback can continue when cache storage is unavailable. */
          } finally {
            await rm(tmp, { force: true }).catch(() => {});
          }
        })();
        pending.add(write);
        try {
          await write;
        } finally {
          pending.delete(write);
          if (!pending.size) writing.delete(entry.id);
        }
      }
      return bytes;
    }
    let first: Buffer | undefined;
    try {
      first = await getBlock(firstIndex);
    } catch {
      req.signal.throwIfAborted();
      return Response.redirect(remote.href, 307);
    }
    const meta = entry as Entry | undefined;
    if (!meta) return Response.redirect(remote.href, 307);
    const end = Math.min(match?.[2] ? Number(match[2]) : meta.total - 1, meta.total - 1);
    if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${meta.total}` } });
    let cursor = start;
    const stream = new ReadableStream({
      async pull(controller) {
        const index = Math.floor(cursor / BLOCK);
        const block = first ?? (await getBlock(index));
        first = undefined;
        const view = block.subarray(cursor % BLOCK, Math.min(block.length, end - index * BLOCK + 1));
        if (!view.length) throw new Error("缓存长度错误");
        controller.enqueue(view);
        cursor += view.length;
        if (cursor > end) controller.close();
      },
    });
    const headers = new Headers({
      "Content-Type": meta.mime,
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    });
    if (range) headers.set("Content-Range", `bytes ${start}-${end}/${meta.total}`);
    return new Response(stream, { status: range ? 206 : 200, headers });
  });
}
