# Texting

In **Settings > Messaging > Text your agent**, signed-in users can open Messages or WhatsApp with a one-time LINK code, or request a verification code for their phone. On Inkbox's shared iMessage router, send the displayed `connect @handle` command first and send LINK in the resulting conversation. A dedicated number supports the prefilled LINK message directly. The same verified phone can reach the same Bots on iMessage, SMS and WhatsApp. Disconnecting a channel in Settings leaves the verified phone on your account for sign-in.

If you started by text, choose **Started by text? Continue with your phone** on the sign-in page. After verifying your phone, you can connect Google from Settings. When an unlinked Google sign-in would create an account, a browser you previously used to verify your phone or open a signed text link offers to verify your existing phone first. The browser hint expires after 90 days and contains no phone number. Google and Apple sign-in bind the provider's verified subject. An email string or a phone typed into the browser alone never joins accounts.

If you already have two accounts, sign in to the account you want to keep. In **Settings > Messaging > Merge accounts**, verify the other account's phone code or Google sign-in. The account you're using keeps its primary Bot and preferences where both accounts have saved preferences. The other Bots keep their transcripts, memories and routines. The merge transfers account records and re-encrypts stored credentials for the destination. It stops if it encounters unclassified data or a conflict that would lose one of the records. If two Bots share a name, the moved Bot gets a numeric suffix. Composio credentials stay with the provider account that authorized them. After a merge, Settings lists the apps to authorize again and any account-keyed files that need manual recovery. Bot files stay with their Bots. Platform tenants cannot merge accounts.

An app connection requested by a Bot can be opened from its signed link. The browser asks before redirecting to the provider. Tool approval replies use the token in the text, such as `yes K7P2` or `no K7P2`, and the browser approval link is single use. Text approvals expire after 15 minutes. WhatsApp replies require a message from the user in the preceding 24 hours. The user can text the line to reopen the window.

## Configure Inkbox

Set `SWARM_ROLE=standalone` and configure the line in **Settings > Messaging** with an Inkbox admin key, or supply the following environment variables.

- `INKBOX_ADMIN_API_KEY` provisions identities and reads the shared router number.
- `INKBOX_API_KEY` is the identity-scoped key used for messaging. Set `INKBOX_IDENTITY_ID` to that identity's ID and `INKBOX_HANDLE` to its shared-router handle.
- `INKBOX_SIGNING_KEY` is the webhook signing secret. Subscribe the identity's inbound events to `https://<your-server>/api/messaging/inkbox/webhook`. Set `INKBOX_TUNNEL=0` when using a public `SERVER_URL` directly.
- `INKBOX_LINE_NUMBER` sets a dedicated E.164 contact number for the prefilled LINK action. `INKBOX_PHONE_NUMBER_ID` is the provider number ID for SMS.
- `INKBOX_LINE_POOL` optionally lists dedicated numbers on this identity, in the form `+15550100101=number_id_a,+15550100102=number_id_b`. Swarm uses the least-loaded line when there is no prior assignment and stores the line on the messaging link. SMS API sends use the stored number ID. iMessage replies use the Inkbox conversation assignment. WhatsApp uses the number provisioned for that channel by the identity.
- `INKBOX_INBOUND_PHONE_LIMIT` and `INKBOX_INBOUND_ACCOUNT_LIMIT` set the per-minute inbound limits. `INKBOX_SEND_INTERVAL_MS` and `INKBOX_ACCOUNT_SEND_INTERVAL_MS` control outbound pacing in this server process.

## Simulate a webhook locally

Use a local standalone server with fixture Inkbox settings and a mocked provider endpoint via `INKBOX_BASE_URL`. Set the same fixture `INKBOX_SIGNING_KEY` on the server and in your shell, then run:

```sh
node scripts/inkbox-webhook-sim.mjs http://localhost:8787 imessage 'Hello from the fixture'
```

The script signs the timestamp and raw payload and posts it under a fixture phone number. The server returns HTTP 204 as soon as it has accepted the event into the SQLite inbox. Run `npm run test:texting` for automated coverage with mocked providers.
