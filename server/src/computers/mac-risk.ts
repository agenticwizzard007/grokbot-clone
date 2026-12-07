/** Conservative approval classifier, not a shell sandbox. Uncertain file paths ask first. */
export function isRiskyMacAction(toolName: string, args: Record<string, unknown> | null | undefined): boolean {
  const a = args ?? {};
  const text = (...keys: string[]) => keys.map(key => typeof a[key] === 'string' ? a[key] as string : '').join(' ');
  const sensitiveApp = /(?:system\s*(?:settings|preferences)|terminal|iterm|ghostty|warp|visual\s*studio\s*code|script\s*editor|automator|keychain\s*access)|com\.apple\.(?:systempreferences|terminal|scripteditor2|automator|keychainaccess)|com\.microsoft\.vscode/i;
  if (toolName === 'open_app') return sensitiveApp.test(text('app'));
  if (['open_browser', 'browser_navigate'].includes(toolName)) return /system\s*(settings|preferences)|x-apple\.systempreferences/i.test(text('url'));
  if (['copy_file_to_mac', 'copy_file', 'delete_file', 'remove_file'].includes(toolName)) {
    // copy_file_to_mac has a fixed Downloads/Swarm destination unless a future tool adds one.
    const paths = toolName === 'copy_file_to_mac' ? ['destination', 'dest', 'target'] : ['path', 'source', 'destination', 'dest', 'target'];
    return paths.some(key => a[key] !== undefined && (typeof a[key] !== 'string' || !withinSwarm(a[key] as string)));
  }
  // Desktop typing is governed by Ask before computer use, not shell text classification.
  if (!['shell', 'computer_job_start'].includes(toolName)) return false;
  const command = text('command').replace(/\\\n/g, '');
  const normalized = command.replace(/["']/g, '');
  // Escaped or expanded command names, substitutions and indirect execution are uncertain.
  if (/[\\`]|\$\(|[<>]\(/.test(command) || /\$/.test(command.replace(/\$HOME(?=\/Downloads\/Swarm(?:\/|\b))/g, '~'))) return true;
  if (/\b(?:sudo|mkfs(?:\.\w+)?|killall|launchctl|csrutil|osascript|shred|srm|truncate|shutdown|reboot|halt|pmset|tccutil|dscl|sysadminctl|passwd|fdesetup|spctl|nvram|eval|exec|source)\b/i.test(normalized)) return true;
  if (/(?:^|[;|&\n])\s*\.\s+|\b(?:ba|z|k)?sh\b[^;\n]*\s-[\w]*c\b/i.test(normalized)) return true;
  if (/\bdiskutil\s+(?:erase\w*|apfs\s+delete\w*)\b|\bdd\b[^;\n]*\bof\s*=|\bdefaults\s+write\b/i.test(normalized)) return true;
  if (/\b(?:chmod|chown)\b[^;\n]*\s-[A-Za-z]*R/.test(normalized)) return true;
  if (/\bkill\s+[^;\n]*(?:-9|SIGKILL)\s+-1\b|\bcrontab\b/i.test(normalized)) return true;
  if (/\bsecurity\s+(?:dump-keychain|find-\S*-password|delete-\S*)\b/i.test(normalized)) return true;
  if (/\bgit\b[^;\n]*\bpush\b[^;\n]*(?:--force(?:[=\s-]|$)|\s-[A-Za-z]*f(?:\s|$)|\s\+\S+)/.test(normalized)) return true;
  if (/\bgit\b[^;|&\n]*\b(?:reset\s+[^;|&\n]*--hard\b|clean\b)/.test(normalized)) return true;
  if (/\|\s*(?:(?:env|sudo)\s+)?(?:\/\S*\/)?(?:(?:ba|z|k)?sh|python[\d.]*|perl|ruby|node)\b/i.test(normalized)) return true;
  if (/\bfind\b[^;\n]*\s-(?:delete|exec\w*)\b|\brsync\b[^;\n]*--delete\b/i.test(normalized)) return true;
  if (/\b(?:python[\d.]*|perl|ruby|node)\b[\s\S]*\b(?:rmtree|unlink|rmSync|remove)\b/.test(normalized)) return true;
  if (/\bopen\b/.test(normalized) && sensitiveApp.test(normalized)) return true;
  // The Mac shell starts at home. Relative paths never prove a safe Bot folder.
  const tokens = command.match(/"[^"\n]*"|'[^'\n]*'|>>?|[;|&\n]|[^\s;|&<>]+/g) ?? [];
  const unquote = (value: string) => value.replace(/^["']|["']$/g, '');
  for (let i = 0; i < tokens.length; i++) {
    if (/^>>?$/.test(tokens[i]) && !withinSwarm(unquote(tokens[i + 1] ?? ''))) return true;
    const op = unquote(tokens[i]).split('/').pop();
    const interpreter = /^(?:python[\d.]*|node|ruby|perl|swift|osascript)$/.test(op ?? '');
    const scriptRunner = /^(?:(?:ba|z)?sh|python[\d.]*)$/.test(op ?? '');
    if (!interpreter && !scriptRunner && !['rm', 'cp', 'mv', 'ditto', 'tee', 'sed'].includes(op ?? '')) continue;
    const rest: string[] = [];
    for (let j = i + 1; j < tokens.length && !/^[;|&\n>]+$/.test(tokens[j]); j++) rest.push(unquote(tokens[j]));
    // Inline code and script files can hide arbitrary actions, even inside the Bot folder.
    if (interpreter && rest.some(token => /^-[^-]*[ce]|^--(?:eval|execute)(?:=|$)/.test(token))) return true;
    if (scriptRunner && rest.some(token => !token.startsWith('-'))) return true;
    if ((op === 'sed' || op === 'perl') && rest.some(token => /^-[^-]*i|^--in-place(?:=|$)/.test(token))) return true;
    if (interpreter || scriptRunner || op === 'sed') continue;
    if (op === 'rm' && rest.some(token => /^-[A-Za-z]*[rR]|^--recursive/.test(token))) return true;
    const paths = rest.filter(token => !token.startsWith('-'));
    if (!paths.length || paths.some(file => !withinSwarm(file))) return true;
  }
  return false;
}
function withinSwarm(file: string): boolean {
  const prefix = /^(?:~|\$HOME|\/Users\/[^/]+)\/Downloads\/Swarm(?:\/|$)/;
  if (!prefix.test(file)) return false;
  const local = file.replace(prefix, '');
  return !/[\\$`*?{}[\]]/.test(local) && !local.split('/').some(part => part.startsWith('.'));
}
export const MAC_RISK_TITLE = 'make a sensitive change on your Mac';
