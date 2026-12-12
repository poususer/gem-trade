export function assetUrl(path: string): string {
  const inline = (globalThis as { __INLINE_ASSETS__?: Record<string, string> }).__INLINE_ASSETS__;
  return inline?.[path] ?? path;
}
