/** Catalog plans are subscription codes, not customer-facing names. */
export function planLabel(provider: string | null | undefined, plan?: string | null): string {
  if (provider !== 'claude-cli' && provider !== 'claude') return 'Codex plan';
  const tiers: Record<string, string> = { max: 'Max', pro: 'Pro', team: 'Team', ultra: 'Ultra', enterprise: 'Enterprise' };
  const code = plan?.trim().toLowerCase().replace(/^claude[ _]+/, '').replace(/[ _]+plan$/, '').replace(/^max[ _](?:5x|20x)$/, 'max') ?? '';
  const tier = Object.hasOwn(tiers, code) ? tiers[code] : null;
  return tier ? `Claude ${tier} plan` : 'Claude plan';
}

/**
 * The plan a selected model really runs on. A model saved from another connected plan
 * (a Codex model on an account whose default plan is Claude) bills that other plan.
 */
export function selectedPlanLabel(selection: { planProvider: 'codex' | 'claude' | null; onAccountPlan: boolean }, accountProvider: string | null | undefined, accountPlan?: string | null): string {
  return selection.planProvider && !selection.onAccountPlan ? planLabel(`${selection.planProvider}-cli`, null) : planLabel(accountProvider, accountPlan);
}
