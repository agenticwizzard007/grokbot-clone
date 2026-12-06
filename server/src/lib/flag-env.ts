/** Pure transport policy: safe to import in provisioners and hosts without opening a tenant database. */
export function isFlagEnvironmentEntry(name: string, value: unknown): value is 'off' | 'log' | 'on' {
  return /^SWARM_FLAG_[A-Z][A-Z0-9_]*$/.test(name) && !/[\r\n]/.test(name)
    && (value === 'off' || value === 'log' || value === 'on');
}

/** Only explicit flag modes cross a tenant boundary; never copy the whole parent environment. */
export function forwardedFlags(environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const flags: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment)) {
    if (isFlagEnvironmentEntry(name, value)) flags[name] = value;
  }
  return flags;
}
