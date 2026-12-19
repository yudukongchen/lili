import { expect, test } from "vitest";

import { selectVideoStream, videoStreamUrl } from "../shared/video-stream";

const ultra = { id: 120, width: 3840, height: 2160, baseUrl: "4k" };
const hd = { id: 80, width: 1920, height: 1080, baseUrl: "1080p" };
const middle = { id: 100, width: 2560, height: 1440, baseUrl: "1440p" };

test("skips all 4K codecs and selects the nearest available resolution", () => {
  expect(selectVideoStream([ultra, { ...ultra, baseUrl: "av1" }, hd, middle])).toBe(middle);
  expect(selectVideoStream([ultra, hd, { ...hd, baseUrl: "other" }])).toBe(hd);
});

test("recognizes portrait HDR at 4K and skips streams without URLs", () => {
  const portrait = { ...ultra, id: 125, width: 2160, height: 3840 };
  const backup = { ...hd, baseUrl: "", backup_url: ["backup"] };
  expect(videoStreamUrl(selectVideoStream([portrait, { ...middle, baseUrl: "" }, backup]))).toBe("backup");
});

test("keeps the default when there is no downgrade or the top tier is not 4K", () => {
  const eightK = { id: 127, width: 7680, height: 4320, baseUrl: "8k" };
  expect(selectVideoStream([ultra])).toBe(ultra);
  expect(selectVideoStream([eightK, ultra, hd])).toBe(eightK);
  expect(selectVideoStream([hd])).toBe(hd);
  expect(selectVideoStream([])).toBeUndefined();
});

test("resumed chunks require the original resolution", () => {
  expect(selectVideoStream([ultra, hd], "3840*2160")).toBe(ultra);
  expect(() => selectVideoStream([hd], "3840*2160")).toThrow("原下载分辨率");
});
