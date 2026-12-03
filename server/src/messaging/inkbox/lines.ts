import { db } from '../../db.js';

type Line = { number: string; id: string };

function pool(): Line[] {
  return (process.env.INKBOX_LINE_POOL ?? '').split(',').flatMap(entry => {
    const [number, id] = entry.trim().split('=');
    return /^\+\d{8,15}$/.test(number) && /^[\w-]{1,100}$/.test(id ?? '') ? [{ number, id }] : [];
  });
}

export function directLine(userId: string, inbound?: string, channel?: string): Line | undefined {
  const lines = pool();
  if (!lines.length) return;
  const existing = db.prepare("SELECT line_number FROM messaging_links WHERE user_id=? AND channel!='whatsapp' AND line_number IS NOT NULL ORDER BY created_at,rowid LIMIT 1")
    .get(userId) as { line_number: string } | undefined;
  const pinned = lines.find(line => line.number === existing?.line_number);
  if (pinned) return pinned;
  const addressed = channel === 'whatsapp' ? undefined : lines.find(line => line.number === inbound);
  if (addressed) return addressed;
  const assignments = db.prepare(`SELECT line_number, count(DISTINCT user_id) AS count FROM messaging_links
    WHERE channel!='whatsapp' GROUP BY line_number`).all() as { line_number: string; count: number }[];
  const counts = new Map(assignments.map(row => [row.line_number, row.count]));
  return lines.reduce((least, line) => (counts.get(line.number) ?? 0) < (counts.get(least.number) ?? 0) ? line : least);
}

export const lineProviderId = (number?: string | null) => pool().find(line => line.number === number)?.id;
export const configuredLine = () => /^\+\d{8,15}$/.test(process.env.INKBOX_LINE_NUMBER ?? '') ? process.env.INKBOX_LINE_NUMBER : undefined;
export const isPoolLine = (number?: string) => !!lineProviderId(number);
