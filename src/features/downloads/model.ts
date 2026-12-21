import type { DownloadTask, DownloadTaskStatus } from "@/domain/download";

import { adaptMediaDownloadTask } from "@/adapters/download/task";

export type DownloadFilter = "all" | "audio" | "video";

export type DownloadTimeOrder = "asc" | "desc";

export interface DownloadTaskView {
  task: DownloadTask;
  source: MediaDownloadTask;
}

export interface DownloadTaskCapabilities {
  canOpen: boolean;
  canPause: boolean;
  canResume: boolean;
  canRetry: boolean;
  canDelete: boolean;
  confirmBeforeDelete: boolean;
}

const activeStatuses = new Set<MediaDownloadStatus>([
  "downloading",
  "downloadPaused",
  "merging",
  "mergePaused",
  "converting",
  "convertPaused",
]);

export const getDownloadTaskCapabilities = (task: MediaDownloadTask): DownloadTaskCapabilities => ({
  canOpen: task.status === "completed" && Boolean(task.savePath),
  canPause: task.status === "downloading",
  canResume: ["downloadPaused", "mergePaused", "convertPaused"].includes(task.status),
  canRetry: task.status === "failed",
  canDelete: true,
  confirmBeforeDelete: activeStatuses.has(task.status),
});

export const mergeDownloadUpdates = (
  tasks: MediaDownloadTask[],
  updates: (Pick<MediaDownloadTask, "id"> & Partial<MediaDownloadTask>)[],
) => {
  const byId = new Map(updates.map(update => [update.id, update]));
  return tasks.map(task => {
    const update = byId.get(task.id);
    return update ? { ...task, ...update } : task;
  });
};

const isRunning = (status: DownloadTaskStatus) => status === "downloading" || status === "processing";

export const createDownloadTaskViews = (
  items: MediaDownloadTask[],
  filter: DownloadFilter,
  order: DownloadTimeOrder = "desc",
): DownloadTaskView[] =>
  items
    .filter(item => filter === "all" || item.outputFileType === filter)
    .map(source => ({ task: adaptMediaDownloadTask(source), source }))
    .sort(({ task: left, source: a }, { task: right, source: b }) => {
      const leftRunning = isRunning(left.status);
      if (leftRunning !== isRunning(right.status)) return leftRunning ? -1 : 1;
      if (!a.createdTime) return b.createdTime ? 1 : 0;
      if (!b.createdTime) return -1;
      return order === "desc" ? b.createdTime - a.createdTime : a.createdTime - b.createdTime;
    });

export const countDownloadStatuses = (items: MediaDownloadTask[]): Record<DownloadTaskStatus, number> => {
  const counts: Record<DownloadTaskStatus, number> = {
    waiting: 0,
    downloading: 0,
    paused: 0,
    processing: 0,
    completed: 0,
    failed: 0,
  };
  items.forEach(item => {
    counts[adaptMediaDownloadTask(item).status] += 1;
  });
  return counts;
};
