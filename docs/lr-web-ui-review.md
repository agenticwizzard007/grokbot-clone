# LR-WEB defaults review

The baseline moves from `424ec86978a697c723c3526b52ed0be73674ccdc` to `629f0abd`, a commit already on main, with exact reviewed node records for the 10 authorized layout changes. Before the rebase, the complete old-pin comparison checked 208 views: 198 exact matches and 10 expected differences. Every changed before/after screenshot pair was opened and visually inspected before updating the pin. The 10 reviewed views retain exact node and token comparisons. No comparator tolerances changed. Pinning a main commit keeps the reference available after a squash merge.

| Inspected view | Reason for accepting the change |
| --- | --- |
| 390-light-settings-general | web-4: Diagnostics is now a full Support row with a 44px View button. Preferences remain aligned, and the new row fits above the fold. |
| 390-dark-settings-general | Same Support row; readable contrast and spacing in dark mode. |
| 1280-light-settings | web-4: the General landing page adds the Support row below Keyboard. The selected General row has a persistent left indicator. |
| 1280-dark-settings | Same landing page change in dark mode; no overlap or lost controls. |
| 1280-light-settings-general | Explicit General route has the same Support row and selected indicator as the Settings landing page. |
| 1280-dark-settings-general | Explicit General route remains aligned in dark mode. |
| 390-light-settings-keys | web-3: removes the server-owner footer and Server defaults disclosure for a normal user. The personal model preference moves up, and Add key remains available. |
| 390-dark-settings-keys | Same role-specific removal in dark mode; controls and text remain readable. |
| 1280-light-settings-keys | Same role-specific removal on desktop; the provider card is unchanged and the personal preference stays aligned. |
| 1280-dark-settings-keys | Same desktop removal in dark mode; selected API keys indicator is visible. |

The phone Settings index is a navigation list, so its two views remain unchanged. The six General differences and four API-key differences account for all 10 measured changes. The older baseline history is retained in `docs/client-defaults-ui-review.md`.

After rebasing on `c3391edd`, all 10 pairs were inspected again with all flags enabled. In that audit, General also contains the Notifications row inherited from #405; its explanatory text, toggle, and task link fit in both themes and sizes, and Support still fits above the fold. The four routine views checked after #408 remain exact geometry matches. The rebase audit is `.context/lr-web/rebase-layout-audit.log`, with pairs in `.context/lr-web/rebase-review/`.

A second rebase on `629f0abd` inherited the Mac download guidance and privacy-link support from #409 and #410. A 16-view comparison of Settings, General, Computer, and sign-in matched the prior reviewed pin exactly. The Computer and phone sign-in screenshots were opened again; the unconfigured privacy link stays absent and collapsed Device access retains its layout. Evidence: `.context/lr-web/mac-rebase-audit/` and `.context/lr-web/mac-rebase-audit.log`.

Evidence from the review worktree:

- Original full comparison and full-size before/after screenshots: `.context/lr-web/original-comparison.json` and `.context/ui-custom/defaults/{baseline,actual}/`.
- All 10 side-by-side review pairs: `.context/lr-web/review/`.
- Earlier all-flags comparison after updating the pin: `.context/lr-web/defaults-stable/`.
- Clean canonical flag-off baseline and branch comparison after verifier correction: `.context/lr-web/verifier-clean/` and `.context/lr-web/verifier-clean.log`.
- Additional visual checks: `.context/launch-web/` covers empty Tasks, Messaging, Vault, General with MCP hovered, and the production 404 at 390px and 1280px in light and dark. `.context/artifacts/sharing-320-{light,dark}.png` verifies the sharing tabs fit at 320px.

The regression suite `npm run test:launch-web` checks task counts beyond the completed-history cap, the empty-workflow state and multi-Bot selector, owner and normal-user Settings guidance, selected versus hovered navigation, Diagnostics toggling, historical job-ID filtering, recognized document routes, fresh artifact schema initialization, and artifact sharing at 320px. All feature flags are enabled by `tests/with-all-flags.cjs`, including isolated child servers, while explicit off controls are preserved.

Verifier correction: the six General records above were mistakenly captured with all flags enabled. The canonical defaults fixture leaves notification flags off, so the Notifications row must be absent. All six fresh flag-off screenshots were visually inspected against the previous captures: Preferences shrinks, Keyboard and Support move up, and Diagnostics remains a standard row. Light and dark views at both widths retain readable spacing and aligned controls. Only these six node records changed; the four API-key records, baseline commit, token checks, and comparison tolerances remain unchanged. Captures are in `.context/lr-web/verifier-general/actual/`, with inspected pairs in `.context/lr-web/verifier-general/review/`.

Reproduce the canonical defaults gate with the stock flag-off fixture, without the all-flags preload:

```sh
CLIENT_SCREENSHOTS=1 npm run test:client-defaults-ui
```

The defaults comparator covers selected geometry and style properties rather than every pixel. Screenshot inspection and the targeted browser assertions cover the changed inner controls and copy.
