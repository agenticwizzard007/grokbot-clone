import { z } from 'zod';

export const galleryBotLimit = 12;
const botId = z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/);
const filters = z.object({
  botId: botId.optional(),
  botIds: z.array(botId).min(1).max(galleryBotLimit).refine(ids => new Set(ids).size === ids.length, 'Choose unique agents.').optional(),
  query: z.string().max(160).regex(/^[^<>\x00-\x1f\x7f]*$/, 'Use plain text.').optional(),
  range: z.enum(['all', '7d', '30d', '90d']).optional(),
}).strict().refine(options => !(options.botId && options.botIds), { path: ['botIds'], message: 'Choose one agent scope.' });

export const galleryOptionsSchema = filters.safeExtend({
  fit: z.enum(['contain', 'cover']).optional(),
  columns: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
});
export const outputGalleryRequestSchema = filters.safeExtend({
  after: z.string().min(1).max(480).regex(/^[A-Za-z0-9_-]+$/).optional(),
  limit: z.number().int().min(1).max(30).optional(),
});
export type GalleryOptions = z.infer<typeof galleryOptionsSchema>;
export type OutputGalleryRequest = z.infer<typeof outputGalleryRequestSchema>;

// Keep image hosts exact. The app CSP consumes this same list to constrain redirects.
export const galleryImageOrigins = [
  'https://media.licdn.com',
  'https://replicate.delivery',
  'https://pbxt.replicate.delivery',
  'https://v3.fal.media',
  'https://oaidalleapiprodscus.blob.core.windows.net',
] as const;

export interface GalleryItem {
  id: string;
  title: string;
  botName: string;
  source: 'file' | 'run' | 'task' | 'message' | 'routine' | 'loop_step' | 'report';
  sourceTitle?: string;
  context?: string;
  sourceHref?: string;
  createdAt: number;
  imageUrl: string;
  downloadUrl?: string;
  external?: boolean;
}
export interface GalleryPage { items: GalleryItem[]; next: string | null }
