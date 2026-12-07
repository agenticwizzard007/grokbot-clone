/** Pure transport policy: safe to import in provisioners and hosts without opening a tenant database. */
export function isFlagEnvironmentEntry(name: string, value: unknown): value is 'off' | 'log' | 'on' {
  return /^SWARM_FLAG_[A-Z][A-Z0-9_]*$/.test(name) && !/[\r\n]/.test(name)
    && (value === 'off' || value === 'log' || value === 'on');
}

/** Narrow product availability allowlist. Credentials and operational controls never cross. */
export function isProductEnvironmentEntry(name: string, value: unknown): value is string {
  return isFlagEnvironmentEntry(name, value)
    || (['UI_CUSTOMIZATION', 'UI_ADAPT', 'UI_AGENT_WIDGETS'].includes(name) && (value === 'on' || value === 'off'))
    || (name === 'HANDOFFS_DISABLED' && (value === '0' || value === '1'));
}

/** Only explicit flag modes cross a tenant boundary; never copy the whole parent environment. */
export function forwardedFlags(environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const flags: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment)) {
    if (isProductEnvironmentEntry(name, value)) flags[name] = value;
  }
  return flags;
}
