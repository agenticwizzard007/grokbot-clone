/** Display name of the app behind an event routine schedule such as `event:GMAIL_NEW_GMAIL_MESSAGE`. */
const KNOWN: Record<string, string> = {
  GITHUB: 'GitHub', GITLAB: 'GitLab', GOOGLECALENDAR: 'Google Calendar', GOOGLEDRIVE: 'Google Drive',
  GOOGLEDOCS: 'Google Docs', GOOGLESHEETS: 'Google Sheets', HUBSPOT: 'HubSpot', LINKEDIN: 'LinkedIn', YOUTUBE: 'YouTube',
};
export function eventAppName(schedule: string): string {
  const slug = schedule.startsWith('event:') ? schedule.slice(6) : schedule;
  const app = (slug.split('_')[0] ?? '').toUpperCase();
  if (!app) return 'the app';
  return KNOWN[app] ?? app.charAt(0) + app.slice(1).toLowerCase();
}
