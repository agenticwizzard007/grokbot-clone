export const MAC_RELEASE_URL = 'https://github.com/agenticwizzard007/grokbot-clone/releases/tag/mac-latest';
export const MAC_DOWNLOAD_URL = 'https://github.com/agenticwizzard007/grokbot-clone/releases/download/mac-latest/Swarm-macOS.dmg';
export const MAC_RELEASE_API = 'https://api.github.com/repos/agenticwizzard007/grokbot-clone/releases/tags/mac-latest';
export type MacReleaseKind = 'signed' | 'unsigned' | 'unknown';

/** Only the release publisher supplies this title and its matching assets. Fail to unknown
 * during publication or a metadata outage, rather than claiming a signed app is unsigned. */
export function macReleaseKind(value: unknown): MacReleaseKind {
  if (!value || typeof value !== 'object') return 'unknown';
  const release = value as { tag_name?: string; name?: string; draft?: boolean; assets?: { name?: string; state?: string }[] };
  if (release.tag_name !== 'mac-latest' || release.draft !== false || !Array.isArray(release.assets)) return 'unknown';
  const assets = new Set(release.assets.filter(asset => asset?.state === 'uploaded').map(asset => asset.name));
  if (!assets.has('Swarm-macOS.dmg')) return 'unknown';
  if (/^Swarm for Mac [0-9.]+ \([0-9]+\), unsigned (fallback|test build)$/.test(release.name ?? '') && !assets.has('appcast.xml')) return 'unsigned';
  if (/^Swarm for Mac [0-9.]+ \([0-9]+\)$/.test(release.name ?? '') && assets.has('appcast.xml') && assets.has('release-manifest.json')) return 'signed';
  return 'unknown';
}

let cached: { expires: number; result: Promise<MacReleaseKind> } | undefined;
export function readMacRelease(): Promise<MacReleaseKind> {
  if (!cached || cached.expires < Date.now()) {
    cached = {
      expires: Date.now() + 60_000,
      result: fetch(MAC_RELEASE_API, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(5000) })
        .then(async response => response.ok ? macReleaseKind(await response.json()) : 'unknown' as const)
        .catch(() => 'unknown' as const),
    };
  }
  return cached.result;
}
