import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

/**
 * Image resizing with the ffmpeg binary the server already ships for speech (ffmpeg-static).
 * No native image library is added. When ffmpeg is unavailable, callers fall back to the
 * original bytes when they are small enough, and otherwise say plainly that the image was not sent.
 */
let ffmpegPath: string | null | undefined;
function ffmpeg(): string | null {
  if (ffmpegPath !== undefined) return ffmpegPath;
  try {
    const p = createRequire(import.meta.url)('ffmpeg-static') as string | null;
    ffmpegPath = p && fs.existsSync(p) ? p : null;
  } catch { ffmpegPath = null; }
  return ffmpegPath;
}

function run(input: Buffer, args: string[], timeoutMs = 20_000): Promise<Buffer | null> {
  const bin = ffmpeg();
  if (!bin) return Promise.resolve(null);
  return new Promise(resolve => {
    const child = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', ...args, 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 32 * 1024 * 1024) child.kill('SIGKILL'); else chunks.push(chunk); });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', code => { clearTimeout(timer); resolve(code === 0 && size > 0 ? Buffer.concat(chunks) : null); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const scale = (side: number) => `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`;

/** One frame, at most `side` pixels on its longest edge. JPEG stays JPEG; everything else becomes PNG (keeps transparency). */
async function resize(data: Buffer, mimeType: string, side: number, quality: number): Promise<{ data: Buffer; mimeType: string } | null> {
  const jpeg = mimeType === 'image/jpeg';
  const out = await run(data, ['-frames:v', '1', '-vf', scale(side), ...(jpeg ? ['-q:v', String(quality), '-f', 'mjpeg'] : ['-compression_level', '9', '-f', 'image2', '-c:v', 'png'])]);
  return out ? { data: out, mimeType: jpeg ? 'image/jpeg' : 'image/png' } : null;
}

/**
 * An image ready for a model request: png or jpeg (accepted by every provider path) under `maxBytes`.
 * Small png and jpeg files pass through unchanged. Returns null when it cannot be made small enough.
 */
export async function imageForModel(data: Buffer, mimeType: string, maxBytes: number): Promise<{ data: Buffer; mimeType: string } | null> {
  if ((mimeType === 'image/png' || mimeType === 'image/jpeg') && data.length <= maxBytes) return { data, mimeType };
  for (const [side, quality] of [[1568, 4], [1280, 6], [1024, 8], [768, 10]] as const) {
    const out = await resize(data, mimeType, side, quality);
    if (!out) break;
    if (out.data.length <= maxBytes) return out;
    // A large PNG that will not shrink enough is tried as a JPEG at the same size.
    if (out.mimeType === 'image/png') {
      const jpeg = await resize(data, 'image/jpeg', side, quality);
      if (jpeg && jpeg.data.length <= maxBytes) return jpeg;
    }
  }
  return data.length <= maxBytes && (mimeType === 'image/gif' || mimeType === 'image/webp') ? { data, mimeType } : null;
}

/** A small preview for chat history: JPEG for photos, PNG otherwise so transparency survives. */
export const thumbnail = (data: Buffer, mimeType: string) => resize(data, mimeType, 480, 5);
