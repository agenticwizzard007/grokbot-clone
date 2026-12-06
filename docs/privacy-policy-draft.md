# Swarm privacy policy draft

UNPUBLISHED DRAFT. The owner must verify this text against the deployed service, fill in the items below, and approve it before publication. This file is not a published policy and must not be used as the app's policy URL.

## Information used to provide Swarm

Swarm stores account information such as your name and the email address or phone number used to access your account. It stores your bots, instructions, conversations, messages, uploaded files, generated files, tasks, routines, approvals, remembered preferences, and usage records so you can return to your work and run scheduled tasks. Voice features process audio when you choose to use them. The iOS camera and photo-library features access material you choose to attach or save; the camera also scans Mac linking codes.

Swarm also uses account sessions, saved settings, provider connection information, and operational records to keep the service working. Hosted provider credentials and computer pairings allow the connections you configure. The native apps keep website data and app preferences on your device. Local notifications can show a bot name and a shortened item title on your device's notification surfaces.

## Providers and connected services

Requests and relevant context are sent to the model provider or plan you select. Depending on your configuration, these may include OpenAI/Codex, Anthropic/Claude, OpenRouter and other supported model APIs. Voice functionality uses the configured voice provider. Provider processing and retention are governed by that provider's terms and privacy policy as well as the account settings you choose.

When you connect an app and authorize an action, Swarm can read or act on information through that connection. Some app connections use Composio as an integration service. Tools can contact websites, execute work on hosted computers, or operate a Mac you link, subject to the permissions and approvals configured for that work. Do not connect accounts or provide information you do not want used for those tasks.

The service relies on hosting, storage and delivery providers. The owner must identify the providers actually enabled for this deployment and the relevant processing locations before publication. Do not treat every optional integration supported by the source code as a processor used by every account.

## Controls and deletion

You can manage connected plans and apps in Settings. You can revoke linked-computer access and remove content through the available product controls. Revoking a Swarm connection does not necessarily erase copies already held by a provider or sign its CLI out on your computer; use that provider's controls where needed.

Settings > Account offers Delete account with confirmation and a recent sign-in check. Account deletion invokes the service's deletion process and, where applicable, provider access revocation. The owner must verify deletion of hosted files, runtime storage, operational records, and backups for the actual deployment and state the retention periods and exceptions before publication. This draft does not promise immediate deletion from backups or third-party systems.

## Owner approval required

Before publishing, add and verify:

- The legal operator's name, contact address, privacy contact and effective date.
- Actual hosting, model, voice, app-connection and messaging processors, processing locations, and international transfer arrangements where applicable.
- Data retention periods, backup expiration, deletion timing and any legal retention obligations.
- Whether diagnostics, analytics, crash reporting or support tools collect additional data, and the relevant choices.
- Applicable rights, request instructions, age restrictions and jurisdiction-specific notices.
- Accurate statements about training, advertising, sale/sharing and tracking based on deployed behavior and provider contracts. The native privacy manifest declares no tracking; that declaration must remain consistent with the complete service.
- Consistency with App Store privacy labels and the capabilities actually enabled at launch.

After approval, publish the policy at an owner-controlled HTTPS URL. Set `PRIVACY_POLICY_URL` on the public Swarm server to that URL, and use the same URL in App Store Connect. Until then the app hides its privacy-policy links.
