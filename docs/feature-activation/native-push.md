# Native notification qualification

APNs credentials are read only by the serving app: APNS_KEY_P8 (raw PEM or base64), APNS_KEY_ID, APNS_TEAM_ID and APNS_TOPIC. They are not part of feature flag propagation. The installed production transport is named `apns`. `/api/push/config` reports a missing sender to the authenticated account. Credentials or an HTTP acceptance are not proof of device delivery.

The transport uses verified TLS and HTTP/2, ES256 provider tokens cached for less than an hour, a ten second timeout and the device's production or sandbox endpoint. Explicit retryable rejection gets at most three dispatch attempts with increasing delay. Uncertain sends are retained as `uncertain` and never replayed or counted as accepted. Permanent failures are `rejected`. Invalid devices are removed. Without a sender the dispatch ledger is untouched. Turning the flag off retains the ledger.

Registration is tied to the existing authenticated session. Delivery removes expired/revoked registrations without extending the session. Another account cannot take an active token. iOS unregisters through its previous in-memory session on account/origin changes and clears old displayed notices. Cross-origin registration stays blocked if the former origin cannot confirm removal. No session credential is persisted by the notification code.

Local alerts reserve the same server receipt as remote dispatch when a device exists, and registration carries prior local receipts across token and flag transitions. A registered iPhone uses remote alerts exclusively; local polling clears resolved notifications. Before registration, local polling remains available. Existing items predate a new device registration and are not re-alerted by the server. Foreground remote alerts share the local seen-item ledger. Notification taps recheck the authenticated needs-you feed before opening a card. Resolution cleanup while an app is terminated runs when it next resumes; no silent/background push capability is added.

Release entitlements use production APNs; Debug uses development. The existing TestFlight workflow checks the App ID via the release pipeline's ASC client, enables only PUSH_NOTIFICATIONS if absent, and reads it back. If denied, the exact portal action is: Apple Developer > Certificates, Identifiers & Profiles > Identifiers > so.swarms.app > Push Notifications > Enable > Save. Regenerate the distribution provisioning profile before signing. Dry runs do not upload to TestFlight.

## Owner-dependent device receipt

Use a test-owned account and fixture bot only. Record server revision, signed build number, iPhone model, iOS version, notification permission, account preference and device environment privately.

1. Install the candidate signed TestFlight build. Open Swarm, sign in to the test account, enable Needs you notifications, and allow the OS prompt when a fixture asks a question. Confirm one production device registration and `senderReady: true` without copying its token.
2. Resolve that question. Background the app, create one new fixture question from a separate test session, and wait for the regular dispatch pass. Record one alert, its timestamp, and one accepted dispatch. Tap it and verify the correct bot/card opens. Keep a screenshot privately.
3. Repeat with the app terminated. After receiving the alert, resolve the fixture elsewhere; tap the stale alert and confirm it does not open a stale card. Resume and confirm the delivered notice is removed.
4. Exercise foreground local-to-remote registration and repeated polls. Confirm a single alert per fixture item, including when the OS notification has been dismissed.
5. Deny notification permission, then separately disable the account preference. Confirm no new alerts. Restore the prior values.
6. Sign out, switch to a second test account, create a fixture on the first, and confirm no first-account alert arrives. Then verify a second-account fixture arrives once. Delete both test registrations and resolve fixtures when finished.
7. Check the selected bot with no model access and then with a usable selection. Verify exactly one web model-access prompt appears without access and disappears with usable access, with no native overlay. Repeated navigation must not create a separate native model-access request. Older web clients retain the native fallback.
8. Verify native global Stop, phone-to-Mac takeover/return, separate browser profiles and idle reopen on the matching companion. Verify free voice/dictation, permission denial and cancellation on the physical devices. These capabilities are owned by their separate implementation lanes; record actual installed revisions and results.

Physical device delivery, signed build qualification, current-runtime production behavior and the access/voice journeys remain pending until their receipts exist. An unsigned archive, simulator UI test or fake transport must not fill a production verification timestamp.
