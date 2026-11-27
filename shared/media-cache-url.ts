/** Audio endpoints used by the regular CDN and the Bilibili MCDN playback service. */
export function isCacheableAudioUrl(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) return false;
  if (url.port === "8082") return url.hostname.endsWith(".mcdn.bilivideo.cn");
  return !url.port && /\.(?:bilivideo\.(?:cn|com)|hdslb\.com)$/i.test(url.hostname);
}
