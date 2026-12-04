# Usage v2: per-plan usage rows

Sidebar Usage card, Usage settings and the model picker's usage details show each connected plan the same way:

- provider logo and plan name (“Claude Code”, “Codex · ChatGPT”)
- “Usage”, with “NN% left” on the right (the tightest window in the sidebar; every window in Settings)
- the window's reset as a relative phrase on its own full-width row: “Weekly limit resets in 6 days”, “Session limit resets in 3h 10m”
- a blue bar for the remaining share (amber at 20% or less, red when used up)

Layout rule: “Usage” and the status share one row as two grid columns (the status column never shrinks). The sub-line is a separate row below, so it can never share pixels with the status, however long the sentence. Long plan names and window labels wrap; nothing is clipped.

Without a current reading there is no number and no bar, only the most specific honest state:

| State | Right side | Sub-line |
| --- | --- | --- |
| No reading yet (Claude or Codex) | Awaiting update | Checking usage… |
| First read failed | Retrying | Couldn’t read Codex usage. Retrying soon. |
| Computer bridge too old for Codex usage | Update needed | Update the computer bridge to show Codex usage. |
| Plan shares no limits (e.g. Codex API-key login) | Not shared | Codex hasn’t shared its plan limits with Swarm. |
| Reading older than 15 minutes | Awaiting update | Last checked 2h 1m ago |
| Every window reset since the reading | Awaiting update | Limit reset · Last checked 5m ago |

Labels: Claude `five_hour` → Session limit, `seven_day` → Weekly limit, `seven_day_sonnet`/`seven_day_opus`/`model_scoped[]` → Weekly limit · model. Codex windows by `windowDurationMins`: 300 → Session limit, 10080 → Weekly limit (not by primary/secondary slot).
Data sources and refresh rules: [CLI subscriptions → Plan usage](../../cli-subscriptions.md#plan-usage-sidebar-usage-settings-model-picker).

Screenshots and geometry check: `node tests/usage-v2-sidebar-ui.mjs` (controlled fixtures). It runs five fixture variants (short; long strings; awaiting first reading; expired + Codex read failed; limit reset + Codex not shared) at 390, 768 and 1280, light and dark. For each it checks the sidebar, Usage settings and model picker details, and fails if any two text lines overlap or any text is clipped (`tests/usage-text-geometry.mjs`).

- `sidebar-{390,768,1280}-{light,dark}.png`: Claude Code and Codex with real-looking readings
- `sidebar-long-{390,768,1280}-{light,dark}.png`: long plan name, long reset phrases, Claude read failed
- `settings-usage-{390,768,1280}-{light,dark}.png`: Usage settings with the long fixture
- `model-usage-long-{390,768,1280}-{light,dark}.png`: model picker details with a long plan name and window label
