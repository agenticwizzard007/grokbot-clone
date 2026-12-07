/** Limits include base64 expansion and JSON framing, in both tunnel directions. */
export const SOCKET_BYTES = 8 * 1024 * 1024;
export const FRAME_BYTES = 12 * 1024 * 1024;
export const BUFFER_BYTES = 16 * 1024 * 1024;
export const REQUEST_BYTES = 10 * 1024 * 1024;
export const CHUNK_BYTES = 65536;
export function decodeFrame(data: unknown, maximum: number): Buffer {
  if (typeof data !== 'string' || data.length > 4 * Math.ceil(maximum / 3) || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error('Invalid tunnel frame.');
  const decoded = Buffer.from(data, 'base64');
  if (decoded.length > maximum) throw new Error('Tunnel frame limit exceeded.');
  return decoded;
}
export async function readRequest(request: Request, signal?: AbortSignal) {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort',cancel,{once:true});
  try {
    while (true) {
      if (signal?.aborted) throw new Error('Request cancelled.');
      const { value, done } = await reader.read();
      if (signal?.aborted) throw new Error('Request cancelled.');
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > REQUEST_BYTES) throw new Error('Request limit exceeded.');
      chunks.push(value);
    }
  } finally { signal?.removeEventListener('abort',cancel); await reader.cancel(); reader.releaseLock(); }
}
/** Gateway-only close codes. 4401 is reserved for a real session or pairing revocation. */
export const RELAY_REVOKED = { code: 4401, reason: 'Session expired or revoked' } as const;
export const RELAY_RECONNECT = { code: 1012, reason: 'Reconnecting to your environment.' } as const;
export const RELAY_FAILED = { code: 1011, reason: 'The screen connection was interrupted.' } as const;
export const RELAY_BUSY = { code: 1013, reason: 'The screen connection is busy. Try again.' } as const;
/**
 * A close code the runtime reported for its local socket, made safe to send to the browser.
 * 1005 and 1006 cannot be sent on the wire, and an older runtime sends no code at all: both
 * become a retryable 1011, never a terminal code the runtime did not choose.
 */
export function relayClose(code: unknown, reason: unknown): { code: number; reason: string } {
  const valid = Number.isInteger(code) && ((code as number) >= 3000 && (code as number) <= 4999
    || (code as number) >= 1000 && (code as number) <= 1014 && ![1004, 1005, 1006].includes(code as number));
  if (!valid) return { ...RELAY_FAILED };
  let text = typeof reason === 'string' ? reason : '';
  // RFC 6455 limits the reason to 123 bytes of UTF-8.
  while (Buffer.byteLength(text) > 123) text = text.slice(0, -1);
  return { code: code as number, reason: text };
}
