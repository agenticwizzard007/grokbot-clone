import path from 'node:path';
import type { ToolCtx, ToolDef, ToolResult } from './tools.js';
import { computers } from '../computers/index.js';
import type { BotScreen, Shot } from '../computers/types.js';
import { readArtifact, recordArtifact } from '../deliverables/artifacts.js';
import { imageInfo } from '../deliverables/images.js';
import { savedFileFor } from '../deliverables/saved-files.js';
import { getBotRow } from '../store.js';
import { botSlug, workHash } from '../lib/user-routes.js';

/**
 * Showing images and files in the chat (fix 1205-b). Before this, no tool could turn a file on a Bot's computer
 * into something the chat can show: save_file only writes UTF-8 text, download_file only fetches public URLs and
 * copy_file_to_mac goes the other way. So a Bot that drew a chart on its cloud computer, or took a screenshot,
 * truthfully said it could not attach images. show_image and attach_file copy the bytes into the owner's saved
 * files (the same owner-only artifacts as save_file), and the chat shows an image inline with download and full
 * size view (PR #336). Other files show as a saved file with a download.
 */

/** The artifact limit (deliverables/artifacts.ts). Larger files stay on the computer. */
export const SHOW_FILE_MAX_BYTES = 10 * 1024 * 1024;
/**
 * Bytes per shell read. The computer's shell keeps the last 40,000 characters of output, so each chunk is read
 * as base64 between markers: 28,672 bytes is 38,232 base64 characters, with room for the markers.
 */
const CHUNK = 28_672;
const PARALLEL = 4;
const START = 'SWARM_FILE<<', END = '>>SWARM_FILE';

export class ShowFileError extends Error {}

/** One shell word, single quoted. A leading ~/ expands to the computer user's home. */
export function shellPath(file: string): string {
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  if (file === '~') return '"$HOME"';
  return file.startsWith('~/') ? `"$HOME"/${quote(file.slice(2))}` : quote(file);
}

const between = (output: string) => {
  const start = output.lastIndexOf(START), end = output.lastIndexOf(END);
  return start >= 0 && end > start ? output.slice(start + START.length, end) : null;
};

/**
 * Read a file from a computer with a shell (the cloud computer, a connected desktop PC or Mac). The size is read
 * first; then chunks are read in parallel and checked against it, so a file that changes or a shell that drops
 * output fails instead of producing a broken image. Paths are relative to the Bot's own folder (the shell's
 * starting folder) or absolute, exactly as the Bot sees them in shell.
 */
export async function readComputerFile(screen: Pick<BotScreen, 'shell'>, file: string, maxBytes = SHOW_FILE_MAX_BYTES): Promise<Buffer> {
  if (!screen.shell) throw new ShowFileError('This computer has no shell to read files from.');
  const f = shellPath(file);
  const probe = await screen.shell(`f=${f}; if [ -d "$f" ]; then echo SWARM_FILE_DIR; exit 3; fi; if [ ! -f "$f" ]; then echo SWARM_FILE_MISSING; exit 3; fi; if [ ! -r "$f" ]; then echo SWARM_FILE_UNREADABLE; exit 3; fi; printf '${START}%s${END}' "$(wc -c < "$f" | tr -d ' ')"`, 30);
  const out = probe.output ?? '';
  if (out.includes('SWARM_FILE_DIR')) throw new ShowFileError(`${file} is a folder. Give the path of one file.`);
  if (out.includes('SWARM_FILE_MISSING')) throw new ShowFileError(`There is no file at ${file} on your computer. Check the path with shell (for example ls) and try again.`);
  if (out.includes('SWARM_FILE_UNREADABLE')) throw new ShowFileError(`${file} cannot be read on your computer.`);
  const size = Number(between(out));
  if (!Number.isSafeInteger(size) || size < 0) throw new ShowFileError(`Could not read ${file} on your computer.`);
  if (size === 0) throw new ShowFileError(`${file} is empty.`);
  if (size > maxBytes) throw new ShowFileError(`${file} is ${(size / 1024 / 1024).toFixed(1)} MB. Files up to ${Math.round(maxBytes / 1024 / 1024)} MB can be shown in the chat; make a smaller copy (for example resize or compress it) and show that.`);
  const count = Math.ceil(size / CHUNK);
  const parts: Buffer[] = new Array(count);
  let next = 0;
  const worker = async () => {
    while (next < count) {
      const index = next++;
      const r = await screen.shell!(`printf '${START}'; dd if=${f} bs=${CHUNK} skip=${index} count=1 2>/dev/null | base64 | tr -d '\\n\\r '; printf '${END}'`, 60);
      const data = between(r.output ?? '');
      if (data === null || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new ShowFileError(`Could not read ${file} on your computer.`);
      parts[index] = Buffer.from(data, 'base64');
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, count) }, worker));
  const content = Buffer.concat(parts);
  if (content.length !== size) throw new ShowFileError(`${file} changed while it was being read. Try again when it is finished.`);
  return content;
}

/** A safe saved-file name from a path on the computer. */
export function showFileName(file: string, fallback = 'file'): string {
  const base = path.posix.basename(file.replace(/\\/g, '/')).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(-120);
  return base && !/^[._-]*$/.test(base) ? base : fallback;
}

const libraryHref = (botId: string) => workHash({ tab: 'Reports', botSlug: botSlug(getBotRow(botId)!) });

/** Library paths (files the user attached, files saved to the Library) read from Swarm's own storage. */
const LIBRARY = /^\/?Library\//;

async function fileBytes(a: { path?: unknown; artifact_id?: unknown }, ctx: ToolCtx): Promise<{ name: string; content: Buffer; mimeType?: string }> {
  if (typeof a.artifact_id === 'string' && a.artifact_id.trim()) {
    const { artifact, content } = readArtifact(ctx.userId, a.artifact_id.trim());
    if (artifact.botId !== ctx.botId) throw new ShowFileError('That saved file belongs to another Bot.');
    return { name: artifact.filename, content, mimeType: artifact.mimeType };
  }
  const file = typeof a.path === 'string' ? a.path.trim() : '';
  if (!file) throw new ShowFileError('Give the path of the file on your computer (for example bar_chart.png or /home/agent/bots/you/bar_chart.png), or a saved artifact_id.');
  if (file.length > 1024 || /[\x00\n\r]/.test(file)) throw new ShowFileError('That path is not valid.');
  if (LIBRARY.test(file) && computers.files.read) {
    const rel = file.replace(LIBRARY, '');
    const content = await computers.files.read(ctx.userId, ctx.botId, rel);
    if (content.length > SHOW_FILE_MAX_BYTES) throw new ShowFileError('That file is larger than 10 MB.');
    return { name: showFileName(rel), content };
  }
  const screen = computers.capabilities.shell ? await computers.screen(ctx.userId, ctx.botId) : null;
  if (!screen?.shell) throw new ShowFileError('This computer has no shell, so files on it cannot be read. Save text with save_file, or fetch a public image with download_file.');
  return { name: showFileName(file), content: await readComputerFile(screen, file) };
}

const failed = (error: unknown): ToolResult => {
  const message = error instanceof Error ? error.message : String(error);
  return { output: message, summary: message.slice(0, 200), isError: true };
};

async function show(a: any, ctx: ToolCtx, imagesOnly: boolean): Promise<ToolResult> {
  if (ctx.roomId) return { output: 'Files can be shown in your own chat, not in a group chat.', isError: true, summary: 'Not available in a group' };
  try {
    const source = await fileBytes(a ?? {}, ctx);
    // A raster image under another extension (chart.dat, a file without one) is recognised by its bytes alone. SVG is
    // text, so it is only read as an image when its name or type says svg (see imageInfo).
    const image = imageInfo(source.content, source.name, source.mimeType) ?? imageInfo(source.content, source.name, 'image/png');
    if (imagesOnly && !image) {
      return { output: `${source.name} is not a png, jpg, webp, gif or svg image, so it cannot be shown inline. Use attach_file to share it as a download.`, isError: true, summary: 'Not an image' };
    }
    // An image saved under a misleading extension keeps its real type, so its preview always works.
    let name = source.name;
    if (image && !imageInfo(source.content, name)) name = `${path.parse(name).name || 'image'}${({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/svg+xml': '.svg' } as Record<string, string>)[image.mimeType]}`;
    const artifact = recordArtifact({ userId: ctx.userId, botId: ctx.botId, jobId: ctx.jobId, filename: name, content: source.content, mimeType: image?.mimeType ?? source.mimeType });
    const href = libraryHref(ctx.botId);
    const saved = savedFileFor(artifact, source.content, href);
    const size = image?.width && image.height ? ` (${Math.round(image.width)}x${Math.round(image.height)})` : '';
    const output = image
      ? `${name}${size} is now shown inline in the chat, with download and full size view. It is also saved to Artifacts (artifact_id ${artifact.id}). Do not paste it again or describe it as unattachable.`
      : `${name} is attached to the chat as a download and saved to Artifacts (artifact_id ${artifact.id}). [View Artifacts](${href})`;
    return { output, summary: image ? `Showed ${name}` : `Attached ${name}`, savedFile: saved };
  } catch (error) { return failed(error); }
}

const parameters = {
  type: 'object', additionalProperties: false, properties: {
    path: { type: 'string', description: 'Path of the file on your computer: relative to your own folder (where shell starts), absolute (for example /home/agent/bots/<you>/chart.png) or ~/... Also accepts a Library path such as Library/Uploads/abc-photo.png.' },
    artifact_id: { type: 'string', description: 'Instead of path: a saved file id from list_deliverables.' },
    caption: { type: 'string', description: 'Optional. Not shown; describe the file in your reply instead.' },
  },
};

export const SHOW_FILE_TOOL_NAMES: ReadonlySet<string> = new Set(['show_image', 'attach_file']);

export const SHOW_FILE_TOOLS: ToolDef[] = [
  {
    name: 'show_image',
    description: 'Show an image in this chat, inline, with download and full size view. Use it for any png, jpg, webp, gif or svg you created or have on your computer (a chart, a diagram, a photo, a screenshot file) by its path. You CAN show images in chat: never say you cannot attach images, and never paste image data or SVG source instead. Up to 10 MB.',
    parameters: { ...parameters, required: [] },
    activity: 'drafting_file',
    label: 'Showing an image',
    impl: (a, ctx) => show(a, ctx, true),
  },
  {
    name: 'attach_file',
    description: 'Attach a file from your computer to this chat by its path (a PDF, spreadsheet, archive, document or image). Images show inline; other files show as a saved file the user can download. Up to 10 MB.',
    parameters: { ...parameters, required: [] },
    activity: 'drafting_file',
    label: 'Attaching a file',
    impl: (a, ctx) => show(a, ctx, false),
  },
];

/** File name for a saved screenshot: screenshot-2026-12-05-153012.png. */
export function screenshotName(mime: string, at = new Date()): string {
  const stamp = at.toISOString().replace(/\.\d+Z$/, '').replace('T', '-').replace(/:/g, '');
  const extension = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as Record<string, string>)[mime] ?? 'png';
  return `screenshot-${stamp}.${extension}`;
}

/**
 * An explicit screenshot (computer_screenshot, browser_take_screenshot) is also saved, so the chat shows it inline
 * and the run log step shows its thumbnail. The model still receives the image itself as input. A failure to save
 * never fails the screenshot.
 */
export function saveScreenshot(ctx: ToolCtx, shot: Pick<Shot, 'image' | 'mime'>): ToolResult['savedFile'] {
  if (ctx.roomId) return undefined;
  try {
    const content = Buffer.from(shot.image, 'base64');
    if (!content.length || content.length > SHOW_FILE_MAX_BYTES) return undefined;
    const image = imageInfo(content, screenshotName(shot.mime), shot.mime);
    if (!image) return undefined;
    const artifact = recordArtifact({ userId: ctx.userId, botId: ctx.botId, jobId: ctx.jobId, filename: screenshotName(image.mimeType), content, mimeType: image.mimeType });
    return savedFileFor(artifact, content, libraryHref(ctx.botId));
  } catch (error) {
    console.warn('[screenshot] could not save a screenshot for the chat', (error as Error).message);
    return undefined;
  }
}
