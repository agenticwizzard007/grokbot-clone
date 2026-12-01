import type { AgentBrief } from '@shared/types';

const normalize = (value: string) => value.trim().toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
// Generated empty-setup copy is not a decision made by the user.
const defaults = new Set([
  'Help the user with their assigned work.',
  'Define the agent’s responsibilities with the user.',
  'Define the work this agent should own.',
  'Complete the user’s assigned work and report results and blockers.',
  'Deliver the outcome agreed with the user.',
  'No detailed brief has been supplied yet.',
].map(normalize));

export const setupText = (value: string) => defaults.has(normalize(value)) ? '' : value.trim();
export function setupItems(values: string[]) {
  const seen = new Set<string>();
  return values.map(setupText).filter(value => {
    const key = normalize(value);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function setupChecklist(brief: AgentBrief) {
  return [
    { label: 'Goal & expected results', complete: !!setupText(brief.purpose) && !!setupItems(brief.success_criteria).length, question: setupText(brief.purpose) ? 'What would a useful result look like? Share the format or quality you expect.' : 'What should this agent achieve, and what would a good result look like?' },
    { label: 'Workflow', complete: brief.workflows.length > 0, question: 'When should the agent start, what steps should it take, and what should it deliver?' },
    { label: 'Action limits', complete: !!brief.action_boundaries.trim(), question: 'What can the agent do on its own, and when should it ask you first?' },
  ];
}
