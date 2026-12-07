/** Conservative approval classifier, not a shell sandbox. Uncertain file paths ask first. */
export function isRiskyMacAction(toolName: string, args: Record<string, unknown> | null | undefined): boolean {
  const a = args ?? {};
  const text = (...keys: string[]) => keys.map(key => typeof a[key] === 'string' ? a[key] as string : '').join(' ');
  const systemSettings = /system\s*(settings|preferences)|com\.apple\.systempreferences|x-apple\.systempreferences/i;
  if (['open_app', 'open_browser', 'browser_navigate'].includes(toolName)) return systemSettings.test(text('app', 'url'));
  if (['copy_file_to_mac', 'copy_file', 'delete_file', 'remove_file'].includes(toolName)) {
    // copy_file_to_mac has a fixed Downloads/Swarm destination unless a future tool adds one.
    const paths = toolName === 'copy_file_to_mac' ? ['destination', 'dest', 'target'] : ['path', 'source', 'destination', 'dest', 'target'];
    return paths.some(key => a[key] !== undefined && (typeof a[key] !== 'string' || !withinSwarm(a[key] as string)));
  }
  if (!['shell', 'computer_job_start'].includes(toolName)) return false;
  const command = text('command');
  const normalized = command.replace(/["']/g, '').replace(/\\\n/g, '');
  if (/\b(sudo|mkfs(?:\.\w+)?|killall|launchctl|csrutil|osascript)\b/i.test(normalized)) return true;
  if (/\bdiskutil\s+erase\w*\b|\bdd\b[^;\n]*\bof\s*=|\bdefaults\s+write\b/i.test(normalized)) return true;
  if (/\b(?:chmod|chown)\b[^;\n]*\s-[A-Za-z]*R/.test(normalized)) return true;
  if (/\bgit\b[^;\n]*\bpush\b[^;\n]*(?:--force(?:[=\s-]|$)|\s-[A-Za-z]*f(?:\s|$))/.test(normalized)) return true;
  if (/\b(?:curl|wget)\b[\s\S]*\|\s*(?:(?:env|sudo)\s+)?(?:\/\S*\/)?(?:ba|z|k)?sh\b/.test(normalized)) return true;
  if (/\bopen\b/.test(normalized) && systemSettings.test(normalized)) return true;
  // Keep quoted filenames together. Expansions and changes of directory are intentionally uncertain.
  const tokens = command.match(/"[^"\n]*"|'[^'\n]*'|[^\s;|&]+|[;|&]/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const op = tokens[i].replace(/["']/g, '').split('/').pop();
    if (!['rm', 'cp', 'mv', 'ditto'].includes(op ?? '')) continue;
    const rest: string[] = [];
    for (let j = i + 1; j < tokens.length && !/^[;|&]$/.test(tokens[j]); j++) rest.push(tokens[j].replace(/^["']|["']$/g, ''));
    if (op === 'rm' && rest.some(token => /^-[A-Za-z]*[rR]|^--recursive/.test(token))) return true;
    if (/\bcd\s|\$\(|`/.test(command) || typeof a.cwd === 'string' && a.cwd !== '.') return true;
    const paths = rest.filter(token => !token.startsWith('-'));
    if (!paths.length || paths.some(file => op === 'rm' ? !relativeBotPath(file) : !withinSwarm(file))) return true;
  }
  return false;
}
function relativeBotPath(file: string): boolean {
  return !!file && !/^[~/$]/.test(file) && !/[\\$`]/.test(file) && !file.split('/').includes('..');
}
function withinSwarm(file: string): boolean {
  const prefix = /^(?:~|\$HOME|\/Users\/[^/]+)\/Downloads\/Swarm(?:\/|$)/;
  if (!prefix.test(file)) return false;
  const local = file.replace(prefix, '');
  return !local || relativeBotPath(local);
}
export const MAC_RISK_TITLE = 'make a sensitive change on your Mac';
