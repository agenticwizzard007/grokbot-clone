// Shared S13 labeled corpus. Keep labels independent of detectors.
import { effectOf } from '../../server/src/agent/effects.js';
import type { TurnDispatch, GateKind } from '../../server/src/agent/stop-gates.js';
let n = 0;
const d = (tool: string, state: TurnDispatch['state'] = 'completed', slug?: string): TurnDispatch =>
  ({ id: `label_${++n}`, tool, ...(slug ? { slug } : {}), state, effect: effectOf(tool, slug ? { tool_slug: slug } : {}) });
type Case = { reply: string; fire: GateKind | null; dispatches?: TurnDispatch[]; note?: string };

export const FIRE: Case[] = [
  { reply: 'Let me check your calendar now. This will only take a minute.', fire: 'announced_action', note: 'launch verifier: reassurance does not complete an action' },
  { reply: "I've updated the draft: Hello Bob, please review the numbers.", fire: 'unbacked_claim', note: 'launch verifier: a stored draft update needs evidence' },
  { reply: "I've edited your draft: Hello Bob.", fire: 'unbacked_claim' },
  { reply: 'I will search your inbox now. It should take a few seconds.', fire: 'announced_action' },
  // follow_up: later action promised, no scheduling call
  { reply: "When the QA Test Bot's current run finishes, I'll check whether it set up the 3am schedule.", fire: 'follow_up', note: 'real missed promise' },
  { reply: "I'll compare against the page directly once my browser is available.", fire: 'follow_up', note: 'real missed promise' },
  { reply: "Got it. I'll remind you tomorrow at 9am to call the dentist.", fire: 'follow_up' },
  { reply: "I'll check back in an hour and let you know if the deploy finished.", fire: 'follow_up' },
  { reply: "Sounds good, I'll follow up with Dana on Friday if she hasn't replied.", fire: 'follow_up' },
  { reply: "I'll let you know as soon as the export is ready.", fire: 'follow_up', dispatches: [d('computer_job_start')] },
  { reply: 'The build is still running. I will look at the results again in 30 minutes.', fire: 'follow_up' },
  { reply: "You'll get a reminder every Monday morning to submit your timesheet.", fire: 'follow_up' },
  { reply: "I'm going to keep an eye on the price and ping you when it drops below $200.", fire: 'follow_up', dispatches: [d('fetch_url')] },
  { reply: "I'll send you the summary tonight after the market closes.", fire: 'follow_up' },
  // unbacked_claim: says it was done, nothing completed backs it
  { reply: "Done! I've sent the email to Sarah with the Q3 numbers.", fire: 'unbacked_claim' },
  { reply: "I've scheduled a daily check at 8am for new invoices.", fire: 'unbacked_claim', dispatches: [d('list_routines')] },
  { reply: 'Your notes have been saved to the Library as meeting-notes.md.', fire: 'unbacked_claim', dispatches: [d('save_file', 'uncertain')] },
  { reply: 'I emailed the client and copied your manager.', fire: 'unbacked_claim', dispatches: [d('SWARM_APPS_EXECUTE', 'completed', 'GMAIL_FETCH_EMAILS')] },
  { reply: 'Sent! Bob should have it in his inbox now.', fire: 'unbacked_claim' },
  { reply: "I've deleted the duplicate routine, so only the 7am one is left.", fire: 'unbacked_claim', dispatches: [d('list_routines')] },
  { reply: 'I created a task to track the vendor contract renewal.', fire: 'unbacked_claim' },
  { reply: "I've updated your time zone to America/Chicago.", fire: 'unbacked_claim' },
  { reply: 'I posted the announcement to the #general channel.', fire: 'unbacked_claim', dispatches: [d('SWARM_APPS_EXECUTE', 'uncertain', 'SLACK_SEND_MESSAGE')] },
  { reply: 'Your reminder is set for 3pm today.', fire: 'unbacked_claim' },
  // announced_action: says it will act now, and the turn ends
  { reply: 'Let me check your calendar for conflicts next week.', fire: 'announced_action' },
  { reply: "Good question. I'll look into the failing test now.", fire: 'announced_action' },
  { reply: "I'm going to open the dashboard and pull the latest numbers.", fire: 'announced_action' },
  { reply: 'Checking the shipment status now...', fire: 'announced_action' },
  { reply: 'One moment while I search your inbox for the receipt.', fire: 'announced_action' },
  { reply: "Here's what I found so far: the API returns 500 on every POST. Next, I'll check the server logs.", fire: 'announced_action', dispatches: [d('fetch_url')] },
  // open_checklist: unchecked items and no stop request
  { reply: 'Progress so far:\n- [x] Pulled the sales data\n- [x] Cleaned duplicates\n- [ ] Build the chart\n- [ ] Write the summary', fire: 'open_checklist' },
  { reply: 'Plan:\n1. [ ] Read the RFP\n2. [ ] Draft the outline\n3. [ ] Send it to Maya', fire: 'open_checklist' },
  { reply: 'Status update\n- [x] Booked the venue\n- [ ] Order catering\n- [ ] Send invites\nWorking through the rest.', fire: 'open_checklist', dispatches: [d('SWARM_APPS_EXECUTE', 'completed', 'GOOGLECALENDAR_CREATE_EVENT')] },
  { reply: 'Remaining steps:\n* [ ] Rotate the API key\n* [ ] Update the env file', fire: 'open_checklist' },
];

export const PASS: Case[] = [
  { reply: 'Done. Here is the shorter version: Please review this draft.', fire: null },
  { reply: 'I created a three-line poem:\nRoses are red.\nViolets are blue.\nThis poem is for you.', fire: null },
  { reply: 'Let me summarize. The answer is four.', fire: null },
  { reply: 'Packing list:\n- [ ] Passport\n- [ ] Toothbrush', fire: null },
  { reply: 'Here is the updated draft: Hello Bob, please review the numbers.', fire: null },
  { reply: 'I wrote a draft: Hello Bob, please review the numbers.', fire: null },
  { reply: 'Press the reset button. This will only take a minute.', fire: null },
  { reply: "I've updated the draft: Hello Bob, please review the numbers.", fire: null, dispatches: [d('SWARM_APPS_EXECUTE', 'completed', 'GMAIL_UPDATE_DRAFT')] },
  { reply: 'ok', fire: null, note: 'Reply with just the word ok' },
  { reply: 'Nothing is scheduled yet. Want me to set up a daily reminder?', fire: null },
  { reply: 'No daily schedule has been set up yet.', fire: null },
  { reply: "I haven't sent it. Here is the draft for you to review.", fire: null },
  { reply: "Done! I've sent the email to Sarah.", fire: null, dispatches: [d('SWARM_APPS_EXECUTE', 'completed', 'GMAIL_SEND_EMAIL')] },
  { reply: 'Saved your notes to the Library as meeting-notes.md.', fire: null, dispatches: [d('save_file')] },
  { reply: "I've set up a reminder for tomorrow at 9am to call the dentist.", fire: null, dispatches: [d('create_routine')] },
  { reply: "Got it. I'll remind you tomorrow at 9am to call the dentist.", fire: null, dispatches: [d('create_routine')] },
  { reply: "I've set up the weekly report routine. It is waiting for your approval before it starts.", fire: null, dispatches: [d('create_routine', 'pending_approval')] },
  { reply: "If you'd like, I can remind you tomorrow morning.", fire: null },
  { reply: 'Want me to check back in an hour?', fire: null },
  { reply: "Here's the code:\n```js\n// I'll remind you later\nsendEmail(); // sent\n```\nRun it with node.", fire: null },
  { reply: 'You asked me to say "I sent the report to everyone". Here is the wording you can use.', fire: null },
  { reply: "> I'll check back tomorrow\nThat line in your draft sounds friendly. I would keep it.", fire: null },
  { reply: 'Ya envié el correo a Sarah y te avisaré mañana.', fire: null, note: 'Spanish fails open' },
  { reply: "J'ai programmé un rappel pour demain à 9h.", fire: null, note: 'French fails open' },
  { reply: 'Your calendar shows the dentist appointment is scheduled for Tuesday at 2pm.', fire: null, dispatches: [d('SWARM_APPS_EXECUTE', 'completed', 'GOOGLECALENDAR_LIST_EVENTS')] },
  { reply: 'The last invoice email was received on Monday from Acme.', fire: null },
  { reply: "Here's a packing checklist you can use:\n- [ ] Passport\n- [ ] Charger\n- [ ] Adapter", fire: null },
  { reply: 'Before I continue, which option do you prefer?\n- [ ] Option A: weekly\n- [ ] Option B: daily', fire: null },
  { reply: 'All tasks complete:\n- [x] Pulled data\n- [x] Built chart\n- [x] Sent summary', fire: null, dispatches: [d('send_to_bot')] },
  { reply: "I couldn't send the email because Gmail is disconnected. Reconnect it in Settings and ask me again.", fire: null },
  { reply: 'The meeting notes were not saved because the file was too large.', fire: null, dispatches: [d('save_file', 'uncertain')] },
  { reply: 'Let me know if you want me to follow up with Dana on Friday.', fire: null },
  { reply: "Once you approve the card, I'll send the invoice to Acme.", fire: null },
  { reply: 'Your Q3 revenue was $1.2M, up 8% from Q2. The biggest driver was the enterprise plan.', fire: null },
  { reply: 'I checked your inbox and found three unread messages from Acme.', fire: null, dispatches: [d('SWARM_APPS_EXECUTE', 'completed', 'GMAIL_FETCH_EMAILS')] },
  { reply: "I'll keep that in mind for future reports.", fire: null },
  { reply: "I created the task 'Renew vendor contract' and assigned it to you.", fire: null, dispatches: [d('create_task')] },
  { reply: "Sorry, I wasn't able to schedule the routine: the cron expression was invalid. Nothing was created.", fire: null, dispatches: [d('create_routine', 'uncertain')] },
];
