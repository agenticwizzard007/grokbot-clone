import { z } from 'zod';
import { dashboardRecommendationSchema } from './dashboard-builder.js';
import { integrationConnectionIdSchema } from './integration-widget.js';
import { containsWidgetSecret, plainText } from './registry-widgets.js';
import { dashboardSchema, widgetSchema } from './schema.js';

export const DASHBOARD_GUIDE_LIMITS = {
  history: 16, message: 1_600, widgets: 12, questions: 3, options: 6, bodyBytes: 64 * 1024,
} as const;
const text = (max: number) => z.string().max(max).trim().min(1)
  .refine(value => !/[\x00-\x08\x0B-\x1F\x7F-\x9F]/.test(value), 'Use plain text.');
const publicText = (max: number) => text(max)
  .refine(value => !containsWidgetSecret(value), 'Leave out credentials.');
const { id: _widgetId, ...widgetFields } = widgetSchema.shape;

const widgetReason = z.object({
  index: z.number().int().min(0).max(DASHBOARD_GUIDE_LIMITS.widgets - 1), reason: publicText(260),
}).strict();
export const dashboardGuideDraftSchema = z.object({
  name: plainText(40, 1),
  description: plainText(200).optional(),
  widgets: z.array(z.object(widgetFields).strict()).min(1).max(DASHBOARD_GUIDE_LIMITS.widgets),
  widgetReasons: z.array(widgetReason).max(DASHBOARD_GUIDE_LIMITS.widgets).optional(),
}).strict().superRefine((proposal, ctx) => {
  const indices = new Set<number>();
  for (const [index, item] of (proposal.widgetReasons ?? []).entries()) {
    if (item.index >= proposal.widgets.length || indices.has(item.index)) {
      ctx.addIssue({ code: 'custom', path: ['widgetReasons', index, 'index'], message: 'Use a unique index from the proposed widgets.' });
    }
    indices.add(item.index);
  }
});

export const dashboardGuideProposalSchema = dashboardGuideDraftSchema.superRefine(({ name, description, widgets }, ctx) => {
  const result = dashboardSchema.safeParse({
    id: 'd_00000000', icon: 'layout-dashboard', name, description,
    widgets: widgets.map((widget, index) => ({ ...widget, id: `w_${String(index).padStart(8, '0')}` })),
  });
  if (!result.success) for (const issue of result.error.issues) {
    ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
  }
});

export const dashboardGuideQuestionSchema = z.object({
  id: z.string().min(1).max(40).regex(/^[a-zA-Z0-9_-]+$/),
  prompt: publicText(280),
  options: z.array(publicText(100)).min(2).max(DASHBOARD_GUIDE_LIMITS.options)
    .refine(options => new Set(options).size === options.length, 'Use distinct options.').optional(),
}).strict();

const questions = z.array(dashboardGuideQuestionSchema).max(DASHBOARD_GUIDE_LIMITS.questions)
  .refine(items => new Set(items.map(item => item.id)).size === items.length, 'Use distinct question IDs.');
const limitations = z.array(publicText(280)).max(8);
const clarification = z.object({ message: publicText(DASHBOARD_GUIDE_LIMITS.message), questions, limitations }).strict();
export const dashboardGuideClarificationSchema = clarification.refine(result => result.questions.length > 0, {
  path: ['questions'], message: 'Ask at least one focused question.',
});
export const dashboardGuideSubmissionSchema = clarification.extend({
  proposal: dashboardGuideDraftSchema,
}).strict();

export const dashboardGuideSourcePreferencesSchema = z.object({
  agentData: z.boolean(),
  connectionIds: z.array(integrationConnectionIdSchema).max(30)
    .refine(ids => new Set(ids).size === ids.length, 'Choose each connected account once.'),
  instructions: z.string().trim().max(1000).optional(),
}).strict();
export type DashboardGuideSourcePreferences = z.infer<typeof dashboardGuideSourcePreferencesSchema>;

export const dashboardGuideTurnSchema = dashboardRecommendationSchema.safeExtend({
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']), content: text(DASHBOARD_GUIDE_LIMITS.message),
  }).strict()).max(DASHBOARD_GUIDE_LIMITS.history),
  proposal: dashboardGuideDraftSchema.optional(),
  sourcePreferences: dashboardGuideSourcePreferencesSchema.optional(),
}).refine(input => !!input.goal || input.messages.some(message => message.role === 'user'), {
  path: ['goal'], message: 'Enter a goal or a message to plan a dashboard.',
});

export type DashboardGuideTurnInput = z.input<typeof dashboardGuideTurnSchema>;
export type DashboardGuideProposal = z.infer<typeof dashboardGuideProposalSchema>;
export type DashboardGuideQuestion = z.infer<typeof dashboardGuideQuestionSchema>;
export type DashboardGuideTurnResponse = {
  requestId: string;
  limitations: string[];
  message: string;
  questions: DashboardGuideQuestion[];
} & ({ status: 'clarification'; proposal?: never } | { status: 'proposal'; proposal: DashboardGuideProposal });
export interface DashboardGuideErrorResponse {
  requestId: string;
  code: string;
  message: string;
  retryable: boolean;
}
export type DashboardGuideStreamEvent =
  | { type: 'progress'; requestId: string; message: string }
  | { type: 'result'; response: DashboardGuideTurnResponse }
  | ({ type: 'error' } & DashboardGuideErrorResponse);
