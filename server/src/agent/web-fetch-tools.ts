import type { ToolDef } from './tools.js';
import { currentRun } from './run-scope.js';
import { recordArtifact } from '../deliverables/artifacts.js';
import { savedFileFor } from '../deliverables/saved-files.js';
import { getBotRow } from '../store.js';
import { botSlug, workHash } from '../lib/user-routes.js';
import { FETCH_LIMITS, FetchRefused, readHtml, safeFetch } from './web-fetch.js';

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const failed = (error: unknown) => {
  const message = error instanceof FetchRefused ? error.message : `Could not fetch it: ${(error as Error)?.message ?? error}`;
  return { output: `${message} Nothing was saved.`, isError: true, summary: message.slice(0, 200) };
};

/**
 * Server-side web access that needs no computer: reading a public page and
 * downloading a public file such as a logo. The computer stays for work that
 * needs interaction, sign-in or rendering.
 */
export const WEB_FETCH_TOOLS: ToolDef[] = [
  {
    name: 'fetch_url',
    description: 'Read a public web page from the server, without a computer. Returns the page title, readable text and image links (logos and icons first). Use it to read public pages or find an image such as a logo. Only use URLs from search results, tool results or the user; never guess a domain. Use the computer only when the task needs clicking, signing in or a rendered screenshot.',
    parameters: obj({ url: { type: 'string', description: 'Public http or https address.' } }, ['url']),
    activity: 'reading_web',
    label: 'Reading a page',
    impl: async (a, ctx) => {
      const summary = `Read: ${String(a.url).slice(0, 400)}`;
      try {
        const page = await safeFetch(String(a.url), { maxBytes: FETCH_LIMITS.pageBytes, signal: currentRun()?.signal });
        if (page.status >= 400) return { output: `The page answered with HTTP ${page.status}.`, isError: true, summary };
        if (page.contentType.startsWith('image/')) return { output: `${page.url} is an image (${page.contentType}, ${page.body.length} bytes). Use download_file to save it.`, summary };
        const body = page.body.toString('utf8');
        if (!/html|xml/.test(page.contentType)) return { output: `${page.url} (${page.contentType})\n\n${body.slice(0, 20_000)}`, summary };
        const read = readHtml(body, page.url);
        return {
          output: [`URL: ${page.url}`, read.title && `Title: ${read.title}`, read.images.length ? `Images (logos and icons first):\n${read.images.map(src => `- ${src}`).join('\n')}` : 'No image links found.',
            `Text:\n${read.text.slice(0, 20_000)}${read.text.length > 20_000 || page.truncated ? '\n(truncated)' : ''}`].filter(Boolean).join('\n\n'),
          summary,
        };
      } catch (error) { return { ...failed(error), summary }; }
    },
  },
  {
    name: 'download_file',
    description: 'Download a public file (for example a logo image) from the server, without a computer, and save it to Artifacts. Returns the saved filename, type and size. Images up to 8 MB.',
    parameters: obj({ url: { type: 'string', description: 'Public http or https address of the file.' }, filename: { type: 'string', description: 'Optional name, for example apple-logo.svg' } }, ['url']),
    activity: 'reading_web',
    label: 'Downloading a file',
    impl: async (a, ctx) => {
      let saved = false;
      try {
        const file = await safeFetch(String(a.url), { maxBytes: FETCH_LIMITS.fileBytes, signal: currentRun()?.signal });
        if (file.status >= 400) return { output: `The server answered with HTTP ${file.status}. Nothing was saved.`, isError: true, summary: `HTTP ${file.status}` };
        if (file.truncated) return { output: `The file is larger than ${FETCH_LIMITS.fileBytes / 1_000_000} MB. Nothing was saved.`, isError: true, summary: 'File too large' };
        const fromUrl = new URL(file.url).pathname.split('/').filter(Boolean).at(-1) ?? 'download';
        const extension = file.contentType === 'image/svg+xml' ? '.svg' : file.contentType === 'image/png' ? '.png' : file.contentType === 'image/jpeg' ? '.jpg' : file.contentType === 'image/webp' ? '.webp' : file.contentType === 'image/gif' ? '.gif' : '';
        let name = String(a.filename || fromUrl).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'download';
        if (extension && !/\.[a-z0-9]{2,5}$/i.test(name)) name += extension;
        const artifact = recordArtifact({ userId: ctx.userId, botId: ctx.botId, jobId: ctx.jobId, filename: name, content: file.body, mimeType: file.contentType });
        saved = true;
        const library = workHash({ tab: 'Reports', botSlug: botSlug(getBotRow(ctx.botId)!) });
        return { output: `Saved ${artifact.filename} (${file.contentType}, ${file.body.length} bytes) from ${file.url} to Artifacts. [View Artifacts](${library})`, summary: `Saved ${artifact.filename}`, savedFile: savedFileFor(artifact, file.body, library) };
      } catch (error) { return saved ? { output: 'The file was saved, but its confirmation could not be prepared. Check Artifacts before repeating the request.',
        summary: 'File saved; confirmation unavailable', isError: true, outcomeUnknown: true } : failed(error); }
    },
  },
];

const COMPUTER_TOOL = /^(?:browser_|computer_|open_browser$|wait_for_browser_access$)/;
const COMPUTER_UNAVAILABLE = /isn['’]t connected|is offline|isn['’]t running yet|no computer|computer is (?:not|un)available|not connected to a computer/i;

/** True when a computer tool failed only because no computer is available. */
export const computerUnavailable = (toolName: string, message: string) => COMPUTER_TOOL.test(toolName) && COMPUTER_UNAVAILABLE.test(message);

/** Guidance returned to the model with that failure, so the run takes another route instead of stopping. */
export const COMPUTER_FALLBACK_HINT = 'No computer is available right now. Do not wait for one. For a public page use fetch_url; for an image or logo use download_file. Ask the user to connect a computer only if the task truly needs clicking, signing in or a rendered screen, and then say why in one plain sentence.';

/** For accounts on the hosted cloud computer: it starts on its own, so there is nothing for the user to connect. */
export const CLOUD_COMPUTER_RETRY_HINT = 'Your hosted cloud computer did not start this time; it starts on its own when you use it. Try the step once more. If it still fails, use fetch_url for a public page or download_file for an image, or tell the user the computer could not start and that you will retry. Never ask the user to connect, start or wake a computer.';
const CLOUD_START_FAILED = /couldn['’]t start|could not start|did not come online|isn['’]t running yet/i;

/**
 * The hint to add when a computer tool fails, for the account's kind of computer ('cloudvm', 'local' PC or Mac, 'orgo'),
 * or null. The "connect a computer" fallback is only for accounts that really use a local companion.
 */
export function computerFailureHint(toolName: string, message: string, kind: string): string | null {
  if (!COMPUTER_TOOL.test(toolName)) return null;
  if (kind === 'cloudvm') return CLOUD_START_FAILED.test(message) ? CLOUD_COMPUTER_RETRY_HINT : null;
  return COMPUTER_UNAVAILABLE.test(message) ? COMPUTER_FALLBACK_HINT : null;
}
