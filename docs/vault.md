# Password vault

Each account has a private vault of logins, cards and secure notes. People type secrets into a dedicated form
(Settings > Vault, or a secure form card an agent requests in chat). Agents never see the values: they work with
references such as `vault_<id>_password`, and the server types the value into the Bot's browser or computer while
it runs the tool.

Code: `server/src/vault/` (crypto, store, origin, fill, redact, rate-limit, routes), `web/src/components/config/VaultSettings.tsx`,
`web/src/components/cards/VaultFormCard.tsx`. Tests: `tests/vault.test.mts`, `tests/ui-custom/vault-settings-ui.mjs`.

## Design

**Data model.** `vault_items` keeps non-secret metadata in clear columns (type, label, site origin, masked username
hint, card last 4, created, updated, last used, approval setting) and every secret field sealed in `sealed`:

| Type | Sealed fields |
| --- | --- |
| login | username, password, totp (base32 key or `otpauth://totp/` link) |
| card | name, number, expiry, cvc (all optional except number) |
| note | note |

Item ids are 96 random bits (24 hex characters). `vault_audit` records create, update, delete, reveal, fill,
denied (the user declined the approval card), fill_blocked (the server refused: wrong origin, no approval, or the page
changed after approval) and fill_failed (allowed or approved, but the computer or page action failed), with user,
item, origin, Bot and time. Values are never written to the audit log. `vault_session_grants` holds "ask once per session" approvals.

**Envelope encryption.**

- Each user has a random 32-byte data key (DEK) in `vault_keys`, stored only wrapped with AES-256-GCM by the master
  key, with the master key id next to it. The wrap AAD binds the user id and key id.
- Each secret field is sealed separately with the DEK (AES-256-GCM, random 96-bit IV). The AAD is
  `["swarm-vault-item", userId, itemId, fieldName, itemRevision, formatVersion]`, so ciphertext copied to another user,
  item or field, or an older revision of the same item, fails authentication. Every update reseals all fields under
  the next revision.
- Key and DEK buffers are zeroed after each operation. JavaScript strings (the decrypted values themselves) cannot be
  zeroed; they live only for the request or fill that needs them, plus the redactor registry described below.
- If no master key is available, every vault endpoint except `GET /api/vault/status` answers
  `503 {"error":"Vault is not configured"}`. There is no plaintext fallback.

**Agent use by reference.**

- `vault_list` returns ids, labels, sites, masked usernames, the fillable references and the approval setting. Never values.
- `vault_fill` (reference, optional `target` from a browser snapshot) and `browser_type` / `browser_fill_form` /
  `computer_type` with a reference as the entire text or value. Embedded references (`"x vault_..."`) are refused.
  `vault_<id>_totp` types the current one-time code. Cards also offer `exp_month` and `exp_year`.
- The tool result is only `filled vault_<id>_<field>`. Errors are scrubbed and say which reference failed.
- `vault_request_login` shows a secure form card in chat and ends the turn. The browser posts the form directly to
  `POST /api/vault/items` with the card's id. The agent is resumed with a system message that contains only the new
  references.
- For 10 minutes after a fill, `browser_evaluate` is refused for that Bot, so a page script cannot read a filled value
  back into the model.

**Origin check.** A login fills only when the Bot browser's top-level page has the same registrable domain (eTLD+1)
as the saved site, with no scheme downgrade (a site saved over https never fills over http) and the same port when the
saved site names one. Otherwise the user must approve that fill for that exact origin. `computer_type` cannot verify
the focused page, so logins typed with it always ask.

**Approval.** Fills reuse the normal approval card. Cards always ask. Logins have a per-item setting: Always ask, Ask
once per session (per Bot and origin, for 8 hours) or Don't ask on the saved site. The approval key is
`vault:<itemId>@<origin>`; at execution the server checks again that an approval exists for that exact tool call
and that the page is still on the approved origin. "Always allow" on a vault card counts as a single allow. Denials
and refused fills are audited.

**Redaction.** `server/src/vault/redact.ts` keeps every decrypted value that is filled or revealed for one hour and
scrubs it (raw, JSON escaped, JS string escaped, URL encoded, HTML escaped) from: tool results (`processCalls`),
transcript rows (`appendRow`/`updateRow`, which also feed analytics and the texting bridge), model history
(`appendHistory`), every model request payload (`callModel`), SSE events (`hub.emit`) and console logs. Values
shorter than 6 characters (CVC, expiry, one-time codes) are scrubbed only from the same Bot's tool results for 30
minutes, because scrubbing them everywhere would mangle ordinary text.

## API

All routes are under `/api/vault`, behind `requireUser` (which applies `requestBoundary`: same-origin and
`sec-fetch-site` CSRF checks, JSON-only bodies, nosniff, no-referrer) and send `Cache-Control: no-store`.
Every query is scoped by the session user id; another user's id, an unknown id and a malformed id all return 404.

| Route | Notes |
| --- | --- |
| `GET /status` | `{ configured, reauthMinutes }` |
| `GET /items`, `GET /items/:id` | metadata only |
| `POST /items` | create; optional `request` answers a chat form card |
| `PATCH /items/:id` | omitted secret fields keep their value, `""` clears an optional one |
| `DELETE /items/:id` | |
| `POST /items/:id/reveal` | the only route that returns secrets; needs a recent sign-in |
| `GET /audit` | last 100 entries |
| `POST /requests/dismiss` | close a chat form card |

Any other path under `/api/vault` answers JSON `404 {"error":"Not found."}` and a listed path with another method
answers JSON `405` with an `Allow` header, both with the same no-store headers; vault URLs never fall through to the
web app's HTML.

Bodies are strict zod schemas with length limits (label 120, password 1024, note 10,000, 32 KB body). Validation
errors name the field, never the value. Secrets never go in URLs.

Rate limits (fixed windows, per user and per client IP, 429 with `Retry-After`): list 120/min (IP 300), create 30/min
(60), edit and delete 60/min (120), reveal 10 per 5 min (20), audit 60/min (200), agent fills 30/min per user and
per Bot.

**Re-authentication for reveal.** Reveal uses the app's existing recent sign-in rule (`requireRecentAuth`: the
session's `authenticated_at` within 10 minutes), the same one that protects API key changes and account deletion.
When it is stale the API returns `401 reauth_required` and Settings shows the existing "Confirm it's you" prompt,
which re-runs the normal sign-in (phone, Google, Apple, OpenRouter, or dev email) and returns to Settings > Vault.
Revealed values hide after 30 seconds, when the row closes, or when the tab is hidden.

## Key setup

Standalone (the shared Fly app):

```sh
fly secrets set VAULT_MASTER_KEY="$(openssl rand -base64 32)" VAULT_MASTER_KEY_ID=v1 -a <app>
```

| Variable | Meaning |
| --- | --- |
| `VAULT_MASTER_KEY` | base64 of exactly 32 random bytes. Required in standalone mode. |
| `VAULT_MASTER_KEY_ID` | id stored with each wrapped DEK. Default `v1`. `[A-Za-z0-9._-]{1,32}`. |
| `VAULT_MASTER_KEYS_PREVIOUS` | JSON map of older ids to base64 keys, e.g. `{"v1":"..."}`, for rotation. |

Tenant mode: if `VAULT_MASTER_KEY` is not set, the master key is derived from the tenant data key file
(`TENANT_DATA_KEY_FILE`) with HKDF-SHA256, salt = tenant id, info `swarm-vault-master-key-v1` (key id `tenant-v1`).
No extra secret is needed per tenant. A tenant that later gets `VAULT_MASTER_KEY` still unwraps `tenant-v1` DEKs and
rewraps them on first use.

**Rotation.**

1. Set the new key and keep the old one readable:
   `fly secrets set VAULT_MASTER_KEY=<new> VAULT_MASTER_KEY_ID=v2 VAULT_MASTER_KEYS_PREVIOUS='{"v1":"<old>"}'`.
2. DEKs are rewrapped lazily on first use. To finish at once run
   `node server/dist/vault/rotate-cli.js` on the machine (or `node --import tsx server/src/vault/rotate-cli.ts`
   in development). It prints how many DEKs it rewrapped and exits non-zero if any could not be unwrapped.
3. When `SELECT key_id, COUNT(*) FROM vault_keys GROUP BY key_id` shows only `v2`, remove
   `VAULT_MASTER_KEYS_PREVIOUS`.

Rotation rewraps DEKs only; item ciphertext is unchanged. Losing every copy of the master key (or the tenant data
key file) makes the vault unrecoverable by design.

## Threat model

Protects against:

- Database or backup disclosure without the master key: only ciphertext and wrapped DEKs.
- Ciphertext substitution across users, items, fields or revisions: AEAD with bound AAD.
- Another signed-in user: user-scoped queries, unguessable ids, 404 for foreign ids.
- CSRF and cross-site reads: `requestBoundary`, JSON-only bodies, SameSite cookies, no-store.
- The model or a prompt injection learning a secret: reference-only tools, server-side fill, central redaction of
  results, transcripts, history, model payloads, SSE and logs, and the `browser_evaluate` cooldown.
- Phishing pages: registrable-domain origin check with per-origin approval and re-check at execution.
- Brute force and scraping: rate limits on list, create, reveal and fill; reveal needs a recent sign-in.

Does not protect against (limits):

- A compromised server process or host: it holds the master key and decrypts on demand.
- A page that the user approved, or that legitimately matches the saved site, reading the value it was given.
- An agent with a root shell on its own computer reading the value out of the browser process after a fill, or
  transforming a value inside the page before it reaches the redactor. The `browser_evaluate` cooldown and the shell's
  scrubbed output reduce but do not remove this.
- Screenshots are images and are not redacted. Password inputs are masked by the browser; a filled username or card
  name can be visible in a screenshot.
- Values shorter than 6 characters are only scrubbed from the filling Bot's tool results.
- The registrable-domain check uses a built-in list of common multi-label and shared-hosting suffixes, not the full
  public suffix list. Unknown shared-hosting suffixes fall back to the last two labels.
- The origin check covers the top-level page. A login form inside a cross-origin iframe is judged by the page around it.
- Rate limits and the redactor registry are in memory per server process and reset on restart.
- The secure form card renders in the web and native apps; the texting bridge (iMessage, SMS, WhatsApp) does not
  forward it, so a texting user must open the app to save a login.
