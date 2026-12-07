# Finalize internal TestFlight

After uploading builds, dispatch **Finalize internal TestFlight** from main in
GitHub Actions. It has no inputs and uses Ubuntu, with the existing
`APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`,
`APP_STORE_CONNECT_KEY_P8` (base64 .p8) and `APPLE_TEAM_ID` secrets. It needs no
Mac, signing keychain or Xcode installation.

For `so.swarms.app` and `so.swarms.app.macos`, the workflow reports the newest five
builds, including marketing version, build number, processing state, encryption
answer, expiry and upload time. It polls a newest PROCESSING build every minute
for at most 20 minutes. Both apps proceed concurrently. INVALID or FAILED produces
a nonzero exit after processing both apps. A timeout reports pending processing;
dispatch again later.

The newest unexpired VALID build is assigned to that app's **Swarm Internal**
group. If its encryption answer is unset, the workflow sets
`usesNonExemptEncryption=false`, matching both Info.plists. Existing answers are
preserved. It reuses an exact internal group, or creates one with access to all
builds; if Apple rejects that request, it retries with explicit build membership.
If the newest upload is invalid or still processing, any older VALID build chosen
from the five is identified by its build number in the log.

Only existing ASC users with ACCOUNT_HOLDER or ADMIN roles are enrolled. Existing
beta testers are reused and associated with each group; duplicate membership is
verified. Tester logs show only their first email character and domain. Apple
refusals include the step, HTTP status, error code and detail after redaction.
A refusal does not stop independent steps or the other app, so review the log even
when the workflow exits successfully. The script never alters ASC user roles,
creates ASC users, deletes resources, or revokes credentials.

API keys are written to a mode-0600 file in a random mode-0700 job directory and
removed in finally, on handled cancellation and by an always-cleanup workflow
step. Requests use fresh JWTs from the shared Apple helper; credentials, headers
and raw responses are never logged. The workflow only supports dispatch on main.

Collection query parameters were checked against Apple's published ASC OpenAPI
schema. Relationships receive no limit parameter. Local mocked regression tests:
`npm run test:apple-testflight-finalize`. The tests make no Apple API calls.
