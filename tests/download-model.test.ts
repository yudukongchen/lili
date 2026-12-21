import { describe, expect, it } from "vitest";

import {
  countDownloadStatuses,
  createDownloadTaskViews,
  getDownloadTaskCapabilities,
  mergeDownloadUpdates,
} from "@/features/downloads/model";

const task = (status: MediaDownloadStatus, outputFileType: MediaDownloadOutputFileType = "audio") =>
  ({ id: `${status}-${outputFileType}`, title: "Track", status, outputFileType }) as MediaDownloadTask;

describe("download task view model", () => {
  it("filters task types while adapting domain status", () => {
    const views = createDownloadTaskViews([task("downloading"), task("completed", "video")], "video");
    expect(views).toHaveLength(1);
    expect(views[0].task).toMatchObject({ output: "video", status: "completed" });
  });

  it("sorts by creation time within each filter and keeps undated records last", () => {
    const tasks = [
      task("waiting"),
      { ...task("completed"), createdTime: 1001 },
      { ...task("completed", "video"), createdTime: 1003 },
      { ...task("failed"), createdTime: 1002 },
    ];
    expect(createDownloadTaskViews(tasks, "all").map(v => v.source.createdTime)).toEqual([1003, 1002, 1001, undefined]);
    expect(createDownloadTaskViews(tasks, "audio", "asc").map(v => v.source.createdTime)).toEqual([
      1001,
      1002,
      undefined,
    ]);
    expect(tasks[0].status).toBe("waiting");
  });

  it("pins downloads, merges and conversions ahead of other tasks in either time order", () => {
    const tasks = [
      { ...task("completed"), createdTime: 500 },
      { ...task("merging", "video"), createdTime: 200 },
      { ...task("downloadPaused"), createdTime: 100 },
      { ...task("downloading"), createdTime: 300 },
      task("converting", "video"),
      { ...task("waiting"), createdTime: 400 },
    ];
    expect(createDownloadTaskViews(tasks, "all").map(v => v.source.createdTime)).toEqual([
      300,
      200,
      undefined,
      500,
      400,
      100,
    ]);
    expect(createDownloadTaskViews(tasks, "all", "asc").map(v => v.source.createdTime)).toEqual([
      200,
      300,
      undefined,
      100,
      400,
      500,
    ]);
  });

  it("moves a resumed task up and restores its position after completion without losing metadata", () => {
    const older = { ...task("downloadPaused", "video"), createdTime: 100, title: "Older" };
    const newer = { ...task("completed", "video"), createdTime: 200, title: "Newer" };
    const tasks = [newer, older, task("downloading")];
    const running = mergeDownloadUpdates(tasks, [{ id: older.id, status: "downloading", downloadProgress: 18 }]);
    expect(createDownloadTaskViews(running, "video").map(v => v.task.title)).toEqual(["Older", "Newer"]);
    const done = mergeDownloadUpdates(running, [{ id: older.id, status: "completed" }]);
    expect(createDownloadTaskViews(done, "video").map(v => v.task.title)).toEqual(["Newer", "Older"]);
    expect(done[1].createdTime).toBe(100);
    expect(older.status).toBe("downloadPaused");
  });

  it("groups raw processing phases into domain status counts", () => {
    expect(countDownloadStatuses([task("merging"), task("converting"), task("failed")])).toMatchObject({
      processing: 2,
      failed: 1,
    });
  });

  it("exposes only actions supported by the current task state", () => {
    expect(getDownloadTaskCapabilities(task("downloading"))).toMatchObject({
      canPause: true,
      canResume: false,
      confirmBeforeDelete: true,
    });
    expect(getDownloadTaskCapabilities({ ...task("completed"), savePath: "/tmp/a.mp3" })).toMatchObject({
      canOpen: true,
      canPause: false,
      confirmBeforeDelete: false,
    });
  });
});
