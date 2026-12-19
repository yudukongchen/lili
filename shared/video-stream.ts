interface VideoStream {
  id: number;
  width: number;
  height: number;
  baseUrl?: string;
  base_url?: string;
  backupUrl?: string[];
  backup_url?: string[];
}

export function videoStreamUrl(stream?: VideoStream) {
  return stream?.baseUrl || stream?.base_url || stream?.backupUrl?.[0] || stream?.backup_url?.[0];
}

// 同一分辨率可能对应多个编码或帧率，保留接口在该档内的顺序。
export function selectVideoStream<T extends VideoStream>(
  streams?: readonly T[],
  resumeResolution?: string,
): T | undefined {
  const available = streams?.filter(stream => videoStreamUrl(stream));
  if (!available?.length) return undefined;
  if (resumeResolution) {
    const original = available.find(stream => [stream.width, stream.height].join("*") === resumeResolution);
    if (original) return original;
    throw new Error("原下载分辨率已不可用，请重新创建下载任务");
  }

  let has4K = false;
  let lower: T | undefined;
  for (const stream of available) {
    const long = Math.max(stream.width, stream.height);
    const short = Math.min(stream.width, stream.height);
    if (stream.id === 127 || long >= 7680 || short >= 4320) return available[0];
    if (stream.id === 120 || long >= 3840 || short >= 2160) {
      has4K = true;
      continue;
    }
    if (long > 0 && short > 0 && (!lower || long * short > lower.width * lower.height)) lower = stream;
  }
  return has4K && lower ? lower : available[0];
}
