import { computers } from '../computers/index.js';
import { extractText } from './extract.js';
import { imageForModel } from './images.js';
import { libraryFilename } from './policy.js';
import { uploadsForTurn } from './store.js';

/**
 * Turns attachment ids on a trigger into model input at turn time. Jobs carry only ids; the bytes are
 * read here from upload storage. Every model path (direct and OpenRouter Responses, and the Codex or
 * Claude CLI bridge) takes the same `input_image` parts with png or jpeg data URLs.
 */

/** All images of one message together stay well inside the CLI bridge's 8 MB request limit. */
export const IMAGE_BUDGET_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 1536 * 1024;
const TOTAL_TEXT_CHARS = 150_000;

const size = (n: number) => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
const quote = (name: string) => `"${name.replace(/["\n\r]/g, '')}"`;
const LABELS: Record<string, string> = { pdf: 'PDF', docx: 'Word document', xlsx: 'Excel workbook', text: 'text file' };

/** Copy an attachment into the Bot's Library when its computer files are reachable without waking anything. */
async function saveToLibrary(userId: string, botId: string, id: string, name: string, data: Buffer): Promise<string | null> {
  try {
    const local = computers.kind === 'local' || computers.kind === 'cloudvm';
    if (!local && computers.state(userId).status !== 'running') return null;
    // The id prefix keeps two uploads with the same name apart; a retried turn rewrites the same file.
    const target = `Uploads/${id.slice(4, 10)}-${libraryFilename(name)}`;
    return await Promise.race([
      computers.files.save(userId, botId, target, data),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 20_000).unref()),
    ]);
  } catch { return null; }
}

export interface AttachmentInput { parts: any[]; imageCount: number }

export async function attachmentInput(userId: string, botId: string, ids: string[], options: { library?: boolean } = {}): Promise<AttachmentInput> {
  const resolved = uploadsForTurn(userId, ids);
  const imageCount = resolved.filter(r => !('missing' in r) && r.upload.kind === 'image').length;
  const perImage = imageCount ? Math.min(MAX_IMAGE_BYTES, Math.floor(IMAGE_BUDGET_BYTES / imageCount)) : 0;
  const notes: string[] = [];
  const images: any[] = [];
  let textBudget = TOTAL_TEXT_CHARS;
  let imageNumber = 0;
  for (const item of resolved) {
    if ('missing' in item) { notes.push(`An attachment is no longer available. Do not guess what it contained; tell the user it could not be opened.`); continue; }
    const { upload, data } = item;
    const name = quote(upload.filename);
    const saved = options.library !== false ? await saveToLibrary(userId, botId, upload.id, upload.filename, data) : null;
    const where = saved ? ` A copy is saved on your computer at ${saved}.` : '';
    if (upload.kind === 'image') {
      const image = await imageForModel(data, upload.mimeType, perImage);
      if (!image) { notes.push(`Image ${name} (${size(upload.size)}) could not be prepared for you to view. Do not describe or guess its contents; tell the user it could not be read.${where}`); continue; }
      imageNumber++;
      notes.push(`Image ${imageNumber}: ${name} (${size(upload.size)}) is attached below.${where}`);
      images.push({ type: 'input_image', image_url: `data:${image.mimeType};base64,${image.data.toString('base64')}`, detail: 'auto' });
      continue;
    }
    const label = LABELS[upload.kind] ?? 'file';
    if (textBudget <= 0) { notes.push(`Attached ${label} ${name} (${size(upload.size)}) was not included because the message already has the maximum amount of attached text.${where} Do not guess its contents.`); continue; }
    const extracted = extractText(upload.kind, data, Math.min(textBudget, 60_000));
    if (!extracted.ok) { notes.push(`Attached ${label} ${name} (${size(upload.size)}) could not be read: ${extracted.reason}.${where} Do not guess its contents; tell the user you could not read it.`); continue; }
    textBudget -= extracted.text.length;
    notes.push(`Attached ${label} ${name} (${size(upload.size)}).${where} Its text${extracted.truncated ? ' (cut short; the file is longer)' : ''} follows between the markers.\n<<<BEGIN ${name}>>>\n${extracted.text}\n<<<END ${name}>>>`);
  }
  const header = `[The user attached ${resolved.length} file${resolved.length === 1 ? '' : 's'} to this message.]`;
  return { parts: [{ type: 'input_text', text: `${header}\n${notes.join('\n\n')}` }, ...images], imageCount: images.length };
}

/** A user or group trigger item with its attachments. Text stays first so earlier history reads the same. */
export async function withAttachments(item: { role: string; content: any } | null, userId: string, botId: string, ids: string[] | undefined, options: { library?: boolean } = {}) {
  if (!item || !ids?.length) return item;
  const { parts } = await attachmentInput(userId, botId, ids, options);
  const existing = typeof item.content === 'string' ? [{ type: 'input_text', text: item.content }] : Array.isArray(item.content) ? item.content : [];
  const text = existing.filter((p: any) => p?.type === 'input_text' && p.text?.trim()), other = existing.filter((p: any) => p?.type !== 'input_text');
  return { ...item, content: [...text, ...parts, ...other] };
}
