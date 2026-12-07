/** User-facing clocks always identify UTC, including missing or invalid account zones. */
export function displayTime(time: number, timeZone: string | null | undefined, options: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' }): string {
  let zone = timeZone || 'UTC';
  try { zone = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone; }
  catch { zone = 'UTC'; }
  return new Intl.DateTimeFormat('en-US', { ...options, timeZone: zone }).format(new Date(time)).replace(/[\u202f\u00a0]/g, ' ') + (zone === 'UTC' ? ' UTC' : '');
}
