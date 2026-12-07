# Feature activation default UI review

Reviewed on ca30275a plus A activation defaults at 390x844 and 1280x900, light and dark. The pinned baseline remains 629f0abd7c354dff241234635f911e1bfed62384; all 208 route/theme/width cases remain required.

The 30 views below were individually inspected from captured screenshots. Phone chat reserves 24 extra pixels for the enabled composer hint; the connection prompt, input and navigation remain visible. Bot General displays selected Runs on controls. General settings adds Notifications. Models and access adds Claude/Codex account controls without replacing existing billing controls. Scrollable content remains reachable and the inspected views show no overlapping controls.

Only these views receive updated expectations. Unchanged node styles and token maps remain pinned. Geometry-only changes use exact before/after rectangles; added setting rows use exact node records. Existing reviewed Support and navigation changes are retained. No tolerance, route coverage, theme coverage or baseline revision changed.

- `390-light-chat`
- `390-light-room`
- `390-light-bot-settings-general`
- `390-light-settings-general`
- `390-light-settings-subscriptions`
- `390-light-chat-empty`
- `390-light-chat-loading`
- `390-light-chat-approval`
- `390-light-chat-declined`
- `390-light-chat-voice`
- `390-light-chat-error`
- `390-dark-chat`
- `390-dark-room`
- `390-dark-bot-settings-general`
- `390-dark-settings-general`
- `390-dark-settings-subscriptions`
- `390-dark-chat-empty`
- `390-dark-chat-loading`
- `390-dark-chat-approval`
- `390-dark-chat-declined`
- `390-dark-chat-voice`
- `390-dark-chat-error`
- `1280-light-bot-settings-general`
- `1280-light-settings`
- `1280-light-settings-general`
- `1280-light-settings-subscriptions`
- `1280-dark-bot-settings-general`
- `1280-dark-settings`
- `1280-dark-settings-general`
- `1280-dark-settings-subscriptions`

Private screenshot evidence: `.context/ui-custom/defaults/actual/<view>.png`; captured node evidence uses the matching `.json` path.

Current-main #450 review: the ten General-settings and approval-transcript captures at 390 and 1280, light and dark, were inspected. General adds the Chat / Show full tool details preference. The approval transcript adds the run-log details disclosure above the approval card (96 px desktop, 100 px phone); the scrollable transcript retains the card and composer/connection controls. Only these ten reviewed records were updated. The pinned baseline, 208-view inventory, tokens, styles and tolerances remain unchanged.
