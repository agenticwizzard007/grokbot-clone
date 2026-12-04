import { z } from 'zod';
import { botIdSchema } from './registry-sources.js';
import type { Widget } from './schema.js';

export interface DashboardAgent {
  id: string;
  name: string;
  label: string;
  mission: string;
  responsibilities: string[];
  successCriteria: string[];
  workflows: { name: string; trigger: string; output: string }[];
  handoffNotes: string[];
  status: string;
  setupRevision: number;
  evidence: { tasks: number; outputs: number; routines: number };
}

export interface DashboardBuilderContext {
  agents: DashboardAgent[];
  relationships: { fromBotId: string; toBotId: string; count: number }[];
}

export interface DashboardRecommendation {
  name: string;
  description: string;
  summary: string;
  goal: string;
  suggestions: DashboardWidgetSuggestion[];
  collaborators: { botId: string; reason: string }[];
  limitations: string[];
}

export interface DashboardWidgetSuggestion {
  id: string;
  title: string;
  reason: string;
  evidence: string[];
  recommended: boolean;
  widget: Omit<Widget, 'id'>;
}

export const dashboardRecommendationSchema = z.object({
  leadBotId: botIdSchema,
  botIds: z.array(botIdSchema).min(1).max(12)
    .refine(ids => new Set(ids).size === ids.length, 'Choose each agent once.'),
  goal: z.string().max(600).trim().default(''),
}).strict().refine(input => input.botIds.includes(input.leadBotId), {
  path: ['botIds'], message: 'Include the lead agent among the selected agents.',
});

export type DashboardRecommendationInput = z.input<typeof dashboardRecommendationSchema>;
