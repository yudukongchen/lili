import { app } from "electron";
import log from "electron-log";
import got from "got";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { FullMediaDownloadTask, MediaDownloadChunk } from "./types";

import { selectVideoStream, videoStreamUrl } from "../../../shared/video-stream";
import { UserAgent } from "../../network/user-agent";
import { appSettingsStore } from "../../store";
import { sanitizeFilename } from "../../utils";
import { getAudioWebStreamUrl } from "../api/audio-stream-url";
import { getDashurl } from "../api/dash-url";
import { convert } from "./ffmpeg-processor";
import { ensureDir, getStreamAudioBandwidth, isUrlValid, removeDirOrFile, sortAudio } from "./utils";

const ChunkSize = 10 * 1024 * 1024; // 10MB
const TempRootDir = path.join(os.tmpdir(), "lili-temp-downloader");

class RangeUnsupported extends Error {}

export class DownloadCore extends EventEmitter {
  public id: string;
  public title!: string;
  public cover?: string;
  public createdTime?: number;
  public bvid?: string;
  public cid?: string | number;
  public sid?: string | number;
  public outputFileType: MediaDownloadOutputFileType = "audio";
  public audioUrl?: string;
  public audioCodecs?: string;
  public audioBandwidth?: number;
  public audioTotalBytes: number = 0;
  public videoUrl?: string;
  public videoResolution?: string;
  public videoFrameRate?: string;
  public videoTotalBytes: number = 0;
  public totalBytes: number = 0;
  public downloadedBytes: number = 0;
  private mergedBytes: number = 0;
  public downloadProgress: number = 0;
  public mergeProgress: number = 0;
  public convertProgress: number = 0;
  public status: MediaDownloadStatus = "waiting";
  public fileName?: string;
  public saveDir: string;
  public tempDir: string = TempRootDir;
  public savePath?: string;
  public audioTempPath?: string;
  public videoTempPath?: string;
  public chunks: MediaDownloadChunk[] = [];
  public error?: string;
  public abortSignal?: AbortSignal;

  constructor(task: FullMediaDownloadTask) {
    super();
    this.id = task.id;
    this.saveDir = appSettingsStore.get("appSettings.downloadPath") || app.getPath("downloads");
    Object.assign(this, task);
    if (!task.tempDir || this.tempDir === TempRootDir) this.tempDir = path.join(TempRootDir, this.id);
    if (!this.title.trim()) {
      this.title = `lili下载-${this.id}`;
    }
  }

  public async start(): Promise<void> {
    try {
      // 获取下载链接
      this.status = "downloading";
      this.emitUpdate();
      if (
        (this.outputFileType === "audio" && !isUrlValid(this.audioUrl)) ||
        (this.outputFileType === "video" &&
          (!isUrlValid(this.videoUrl) || (Boolean(this.audioCodecs) && !isUrlValid(this.audioUrl))))
      ) {
        await this.setDownloadUrl();
      }

      // 获取文件大小
      await this.setDownloadBytes();

      // 清空旧的分块信息，防止断点续传时重复添加
      this.chunks = [];
      if (this.audioTotalBytes > 0) {
        this.splitChunks({ type: "audio", totalSize: this.audioTotalBytes, chunkSize: ChunkSize });
      }
      if (this.outputFileType === "video") {
        this.splitChunks({ type: "video", totalSize: this.videoTotalBytes, chunkSize: ChunkSize });
      }

      // 设置临时文件夹
      this.tempDir = path.join(TempRootDir, this.id);
      if (this.audioTotalBytes > 0) {
        this.audioTempPath = path.join(this.tempDir, "audio.m4s");
      }
      if (this.outputFileType === "video") {
        this.videoTempPath = path.join(this.tempDir, "video.m4s");
      }
      await ensureDir(this.tempDir);

      // 下载分块
      await this.downloadChunks();

      // @ts-ignore 因为pause这里的status会被设置为暂停
      if (this.status === "downloadPaused" || this.abortSignal?.aborted) {
        return;
      }

      // 合并分块
      await this.mergeChunks();

      // @ts-ignore 因为pause这里的status会被设置为暂停
      if (this.status === "mergePaused" || this.abortSignal?.aborted) {
        return;
      }

      // ffmepg 转换
      await this.convertTempFileByFFmpeg();

      this.status = "completed";
      this.emitUpdate();
    } catch (error) {
      if (
        this.status === "downloadPaused" ||
        this.status === "mergePaused" ||
        this.status === "convertPaused" ||
        this.abortSignal?.aborted
      ) {
        return;
      }
      this.logError("download error", error);
      this.status = "failed";
      this.error = error instanceof Error ? error.message : String(error);
      this.emitUpdate();
    }
  }

  public pause(): void {
    switch (this.status) {
      case "downloading":
        this.status = "downloadPaused";
        break;
      case "merging":
        this.status = "mergePaused";
        break;
      case "converting":
        this.status = "convertPaused";
        break;
      default:
        break;
    }
    this.emitUpdate();
  }

  public async resume() {
    try {
      switch (this.status) {
        case "downloadPaused":
          await this.start();
          break;
        case "mergePaused": {
          await this.mergeChunks();
          if (this.status === "mergePaused" || this.abortSignal?.aborted) return;
          await this.convertTempFileByFFmpeg();
          if (this.status === "convertPaused" || this.abortSignal?.aborted) return;
          this.status = "completed";
          this.emitUpdate();
          break;
        }
        case "convertPaused": {
          await this.convertTempFileByFFmpeg();
          if (this.status === "convertPaused" || this.abortSignal?.aborted) return;
          this.status = "completed";
          this.emitUpdate();
          break;
        }
        default:
          break;
      }
    } catch (error) {
      this.logError("resume error", error);
      this.status = "failed";
      this.error = error instanceof Error ? error.message : String(error);
      this.emitUpdate();
    }
  }

  public async cancel(): Promise<void> {
    this.removeAllListeners();
    this.chunks = [];
    await this.deleteChunkFiles();
    await this.deleteTempFiles();
  }

  private async setDownloadUrl() {
    if (this.sid) {
      const getStreamUrlRes = await getAudioWebStreamUrl(this.sid);

      if (getStreamUrlRes.data?.cdns?.[0]) {
        const isFlac = getStreamUrlRes?.data?.type === 3;
        this.audioUrl = getStreamUrlRes.data?.cdns?.[0];
        this.audioCodecs = isFlac ? "flac" : "aac";
        this.audioBandwidth = getStreamAudioBandwidth(getStreamUrlRes?.data?.type);
      }
    } else if (this.bvid && this.cid) {
      const dashData = await getDashurl({
        bvid: this.bvid,
        cid: this.cid,
        fnval: 4048,
      });

      const audioList = sortAudio(dashData?.data?.dash?.audio ?? []);
      const flacAudio = dashData?.data?.dash?.flac?.audio;
      const dolbyAudio = dashData?.data?.dash?.dolby?.audio?.[0];
      this.audioUrl =
        flacAudio?.baseUrl ||
        flacAudio?.backupUrl?.[0] ||
        dolbyAudio?.baseUrl ||
        dolbyAudio?.backupUrl?.[0] ||
        audioList[0]?.baseUrl ||
        audioList[0]?.backupUrl?.[0];
      this.audioCodecs = flacAudio?.codecs || dolbyAudio?.codecs || audioList[0]?.codecs;
      this.audioBandwidth = flacAudio?.bandwidth || dolbyAudio?.bandwidth || audioList[0]?.bandwidth;
      if (this.outputFileType === "video") {
        const resumeResolution = this.chunks.some(chunk => chunk.type === "video") ? this.videoResolution : undefined;
        const video = selectVideoStream(dashData?.data?.dash?.video, resumeResolution);
        this.videoUrl = videoStreamUrl(video);
        this.videoResolution = video ? `${video.width}*${video.height}` : undefined;
        const frameRate = video?.frameRate || video?.frame_rate;
        this.videoFrameRate = frameRate ? String(Math.floor(Number(frameRate))) : "";
      }
    }

    // 有些视频可能没有音频流
    if (this.outputFileType === "audio" && !this.audioUrl) {
      throw new Error("can't get audio url");
    }

    if (this.outputFileType === "video" && !this.videoUrl) {
      throw new Error("can't get video url");
    }
  }

  private async setDownloadBytes() {
    this.totalBytes = 0;
    if (this.audioUrl) {
      const audioSize = await this.getContentLength(this.audioUrl!);
      if (!audioSize) {
        throw new Error("can't get audio file size");
      }
      this.audioTotalBytes = audioSize;
      this.totalBytes += audioSize;
    }

    if (this.outputFileType === "video") {
      const videoSize = await this.getContentLength(this.videoUrl!);
      if (!videoSize) {
        throw new Error("can't get video file size");
      }
      this.videoTotalBytes = videoSize;
      this.totalBytes += videoSize;
    }
  }

  private async convertTempFileByFFmpeg() {
    if (this.outputFileType === "video" && (!this.videoTempPath || !fs.existsSync(this.videoTempPath))) {
      throw new Error("can't get video temp path");
    }

    this.status = "converting";
    this.emitUpdate();
    const sanitizedTitle = sanitizeFilename(this.title);
    this.fileName = `${sanitizedTitle}${this.getAudioExt()}`;
    if (this.outputFileType === "video") {
      this.fileName = `${sanitizedTitle}${this.getVideoExt()}`;
    }
    await ensureDir(this.saveDir);
    this.savePath = path.join(this.saveDir, this.fileName);
    const finalSavePath = await convert({
      outputFileType: this.outputFileType!,
      audioTempPath: this.audioTempPath,
      videoTempPath: this.videoTempPath,
      outputPath: this.savePath,
      onProgress: (percent: number) => {
        this.convertProgress = percent;
        this.emitUpdate();
      },
      signal: this.abortSignal,
    });
    this.savePath = finalSavePath;
    this.fileName = path.basename(finalSavePath);
    this.emitUpdate();
    await this.deleteTempFiles();
  }

  private async deleteChunkFiles() {
    await Promise.all(this.chunks.map(chunk => removeDirOrFile(path.join(this.tempDir!, chunk.name))));
  }

  private async deleteTempFiles() {
    await removeDirOrFile(this.tempDir!);
  }

  private async getContentLength(url: string) {
    const options = {
      headers: this.getHeaders(),
      timeout: { request: 10000 },
      retry: { limit: 3 },
      signal: this.abortSignal,
    };

    try {
      const response = await got.head(url, options);
      const len = response.headers["content-length"];
      return len ? parseInt(len, 10) : 0;
    } catch {
      return await new Promise<number>(resolve => {
        const stream = got.stream(url, {
          ...options,
          method: "GET",
          signal: this.abortSignal,
        });

        stream.on("response", response => {
          const len = response.headers["content-length"];
          stream.destroy();
          resolve(len ? parseInt(len, 10) : 0);
        });

        stream.on("error", () => {
          resolve(0);
        });
      });
    }
  }

  private getHeaders() {
    return {
      Origin: "https://www.bilibili.com",
      Referer: "https://www.bilibili.com",
      "User-Agent": UserAgent,
    };
  }

  /**
   * 根据音频编码选择合适的文件扩展名
   */
  private getAudioExt() {
    if (this.audioCodecs?.toLowerCase().includes("flac")) {
      return ".flac";
    }
    if (this.audioCodecs?.toLowerCase().includes("mp3")) {
      return ".mp3";
    }
    return ".m4a";
  }

  private getVideoExt() {
    // 无损音频输出视频格式
    if (this.audioCodecs?.toLowerCase().includes("flac")) {
      return ".mkv";
    }
    return ".mp4";
  }

  private splitChunks({
    type,
    totalSize,
    chunkSize,
  }: {
    type: MediaDownloadOutputFileType;
    totalSize: number;
    chunkSize: number;
  }) {
    const chunksCount = Math.ceil(totalSize / chunkSize);

    for (let i = 0; i < chunksCount; i++) {
      const start = i * chunkSize;
      const end = Math.min((i + 1) * chunkSize - 1, totalSize - 1);
      this.chunks.push({
        type,
        name: `${type}.part${i + 1}`,
        start,
        end,
        done: false,
      });
    }
  }

  private async writeDownload(chunk: MediaDownloadChunk, offset: number, signal: AbortSignal, full = false) {
    const { type, start, end } = chunk;
    const url = type === "audio" ? this.audioUrl : this.videoUrl;
    if (!url) throw new Error(`${type} url is missing`);
    const total = type === "audio" ? this.audioTotalBytes : this.videoTotalBytes;
    const from = start + offset;
    const stream = got.stream(url, {
      headers: { ...this.getHeaders(), ...(full ? {} : { Range: `bytes=${from}-${end}` }) },
      signal,
      decompress: false,
    });
    try {
      const [response] = await once(stream, "response");
      if (!full && response.statusCode === 200) throw new RangeUnsupported();
      if (
        full
          ? response.statusCode !== 200
          : response.statusCode !== 206 ||
            response.headers["content-range"]?.toLowerCase() !== `bytes ${from}-${end}/${total}`
      ) {
        throw new Error("下载响应的字节范围与请求不符");
      }
      const expected = end - from + 1;
      let received = 0;
      const counter = new Transform({
        transform: (data, _, callback) => {
          received += data.length;
          if (received > expected) return callback(new Error("下载数据超出预期长度"));
          this.downloadedBytes += data.length;
          this.downloadProgress = Math.round((this.downloadedBytes / this.totalBytes) * 100);
          this.emitUpdate();
          callback(null, data);
        },
      });
      const file = path.join(this.tempDir, chunk.name);
      await pipeline(stream, counter, fs.createWriteStream(file, { flags: offset ? "a" : "w" }), { signal });
      if (received !== expected) throw new Error("下载数据不完整");
      chunk.done = true;
    } finally {
      stream.destroy();
    }
  }

  private async downloadChunks() {
    this.downloadedBytes = 0;
    const taskSignal = this.abortSignal;
    for (const type of ["audio", "video"] as const) {
      const chunks = this.chunks.filter(chunk => chunk.type === type);
      if (!chunks.length) continue;
      const before = this.downloadedBytes;
      const controller = new AbortController();
      const signal = taskSignal ? AbortSignal.any([taskSignal, controller.signal]) : controller.signal;
      const pending = chunks.values();
      const worker = async () => {
        for (const chunk of pending) {
          signal.throwIfAborted();
          const file = path.join(this.tempDir, chunk.name);
          const expected = chunk.end - chunk.start + 1;
          const stat = await fs.promises.stat(file).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
          const offset = stat && stat.size <= expected ? stat.size : 0;
          this.downloadedBytes += offset;
          if (offset === expected) chunk.done = true;
          else await this.writeDownload(chunk, offset, signal);
        }
      };
      const workers = Array.from({ length: Math.min(5, chunks.length) }, worker);
      try {
        await Promise.all(workers);
      } catch (error) {
        controller.abort();
        await Promise.allSettled(workers);
        taskSignal?.throwIfAborted();
        if (!(error instanceof RangeUnsupported)) throw error;
        const full = { type, name: `${type}.full`, start: 0, end: chunks[chunks.length - 1].end, done: false };
        this.downloadedBytes = before;
        await this.writeDownload(full, 0, taskSignal ?? new AbortController().signal, true);
        this.chunks = [...this.chunks.filter(chunk => chunk.type !== type), full];
      }
    }
  }

  private async mergeChunks() {
    this.status = "merging";
    this.mergedBytes = 0;
    if (this.audioTempPath && fs.existsSync(this.audioTempPath)) {
      const audioMergedSize = fs.statSync(this.audioTempPath).size;
      this.mergedBytes += audioMergedSize;
    }
    if (this.videoTempPath && fs.existsSync(this.videoTempPath)) {
      const videoMergedSize = fs.statSync(this.videoTempPath).size;
      this.mergedBytes += videoMergedSize;
    }
    this.mergeProgress = this.totalBytes ? Math.round((this.mergedBytes / this.totalBytes) * 100) : 0;
    this.emitUpdate();
    await this.mergeChunkByFileType("audio", this.audioTempPath!);
    await this.mergeChunkByFileType("video", this.videoTempPath!);
    await this.deleteChunkFiles();
    this.chunks = [];
  }

  private async mergeChunkByFileType(type: MediaDownloadOutputFileType, destPath: string): Promise<void> {
    const chunks = this.chunks.filter(chunk => chunk.type === type);
    if (chunks.length === 0) return;

    let startIndex = 0;

    // 检查已合并的文件大小，支持断点合并
    if (fs.existsSync(destPath)) {
      const stat = fs.statSync(destPath);
      const mergedSize = stat.size;
      let accumulatedSize = 0;

      for (let i = 0; i < chunks.length; i++) {
        const chunkSize = chunks[i].end - chunks[i].start + 1;
        if (mergedSize >= accumulatedSize + chunkSize) {
          // 该chunk已完整合并
          accumulatedSize += chunkSize;
          startIndex = i + 1;
        } else {
          // 该chunk部分合并或未合并，截断文件到上一个完整chunk的结束位置
          try {
            const fd = fs.openSync(destPath, "r+");
            fs.ftruncateSync(fd, accumulatedSize);
            fs.closeSync(fd);
          } catch {
            // 如果截断失败，可能需要重头合并，这里简单处理为从0开始（通过不设置startIndex）
            await removeDirOrFile(destPath);
            startIndex = 0;
          }
          break;
        }
      }
    }

    if (startIndex >= chunks.length) {
      // 全部合并完成
      return;
    }

    if (this.abortSignal?.aborted) return;

    for (let i = startIndex; i < chunks.length; i++) {
      if (this.abortSignal?.aborted) {
        return;
      }

      const chunk = chunks[i];
      const chunkPath = path.join(this.tempDir, chunk.name);

      const readStream = fs.createReadStream(chunkPath);
      readStream.on("data", dataChunk => {
        this.mergedBytes += dataChunk.length;
        this.mergeProgress = this.totalBytes ? Math.round((this.mergedBytes / this.totalBytes) * 100) : 0;
        this.emitUpdate();
      });

      await pipeline(readStream, fs.createWriteStream(destPath, { flags: "a" }), {
        signal: this.abortSignal,
      });
    }
  }

  private logError(title: string, error: unknown) {
    log.error(title, error);
    log.error("[download core]", {
      id: this.id,
      status: this.status,
      bvid: this.bvid,
      cid: this.cid,
      sid: this.sid,
      title: this.title,
      outputFileType: this.outputFileType,
      audioUrl: this.audioUrl,
      audioCodecs: this.audioCodecs,
      audioBandwidth: this.audioBandwidth,
      videoUrl: this.videoUrl,
      videoResolution: this.videoResolution,
      videoFrameRate: this.videoFrameRate,
      totalBytes: this.totalBytes,
      downloadedBytes: this.downloadedBytes,
      downloadProgress: this.downloadProgress,
      mergeProgress: this.mergeProgress,
      convertProgress: this.convertProgress,
      tempDir: this.tempDir,
      savePath: this.savePath,
    });
  }

  private emitUpdate() {
    this.emit("update", {
      id: this.id,
      status: this.status,
      audioCodecs: this.audioCodecs,
      audioBandwidth: this.audioBandwidth,
      videoResolution: this.videoResolution,
      videoFrameRate: this.videoFrameRate,
      totalBytes: this.totalBytes,
      downloadedBytes: this.downloadedBytes,
      downloadProgress: this.downloadProgress,
      mergeProgress: this.mergeProgress,
      convertProgress: this.convertProgress,
      savePath: this.savePath,
      error: this.error,
    });
  }
}
