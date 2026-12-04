# Usage v2: per-plan usage rows

Sidebar Usage card, Usage settings and the model picker's usage details show each connected plan the same way:

- provider logo and plan name (“Claude Code”, “Codex · ChatGPT”)
- “Usage”, with “NN% left” on the right (the tightest window in the sidebar; every window in Settings)
- the window's reset as a relative phrase: “Weekly limit resets in 6 days”, “Session limit resets in 3h 10m”
- a blue bar for the remaining share (amber at 20% or less, red when used up)

Without a current reading there is no number and no bar, only the most specific honest state:

| State | Right side | Sub-line |
| --- | --- | --- |
| Codex (no permitted quota source) | Not shared | Codex hasn’t shared its plan limits with Swarm. |
| No reading yet | Checking… | Checking usage… |
| First read failed | Retrying | Couldn’t read Claude Code usage. Retrying soon. |
| Reading older than 15 minutes | Awaiting update | Last checked 2h ago |
| Every window reset since the reading | Awaiting update | Limit reset · Last checked 5m ago |

Labels: Claude `five_hour` → Session limit, `seven_day` → Weekly limit, `seven_day_sonnet`/`seven_day_opus`/`model_scoped[]` → Weekly limit · model.
Data sources and refresh rules: [CLI subscriptions → Plan usage](../../cli-subscriptions.md#plan-usage-sidebar-usage-settings-model-picker).

Screenshots (`node tests/usage-v2-sidebar-ui.mjs`, controlled summary data): sidebar at 1280 and 390, light and dark; Usage settings at 1280.
