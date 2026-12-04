import { z } from 'zod';
import { getSetup, saveWorkflowPlan, saveWorkflowPlanSchema } from '../bot-setup.js';
import { getBotRow } from '../store.js';
import type { ToolDef } from './tools.js';

export const WORKFLOW_PLAN_TOOLS: ToolDef[] = [
  {
    name: 'get_workflow_plans',
    description: 'Read your saved workflow plans, visual graphs and current revision. Workflow indexes start at zero. These are planned actions, not execution results.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    activity: 'working', label: 'Reading workflow plan',
    impl: async (_args, ctx) => {
      const bot = getBotRow(ctx.botId);
      if (!bot || bot.user_id !== ctx.userId || bot.hidden || bot.parent_bot_id || bot.kind === 'room') return { output: 'Agent not found.', isError: true };
      const setup = getSetup(ctx.botId);
      return { output: JSON.stringify({ revision: setup?.onboarding.revision ?? null, workflows: setup?.brief.workflows ?? [] }) };
    },
  },
  {
    name: 'save_workflow_plan',
    description: 'Save a visual flowchart explaining one of your existing active workflows. First read get_workflow_plans. Include connected triggers, named information sources, every agent action, labeled decisions and outputs with destinations. Stay faithful to the agreed steps and action limits; do not invent access or new work. Only updates the explanatory graph, not the trigger, steps, outputs, permissions or execution. During setup use save_agent_setup instead.',
    parameters: (() => { const { $schema, ...schema } = z.toJSONSchema(saveWorkflowPlanSchema, { io: 'input' }); return schema; })(),
    activity: 'working', label: 'Mapping workflow',
    impl: async (args, ctx) => {
      try { return { output: JSON.stringify(saveWorkflowPlan(ctx.botId, ctx.userId, args)), summary: 'Workflow map saved in Tasks' }; }
      catch (error) { return { output: (error as Error).message, isError: true }; }
    },
  },
];
