# Public Mac download layout review

The public homepage now has a Download for Mac footer below the existing form. The footer links directly to `/download/mac`, which redirects to the rolling public GitHub asset. It reuses the existing installation guidance and correctly states macOS 14, matching `MACOSX_DEPLOYMENT_TARGET` in the Mac project. It is absent from native apps, explicit `/signin`, and signed-in screens. Computer settings and the public Mac linking page use the same download route.

All eight before/after pairs were opened and inspected using the stock flag-off client-defaults fixture, which pins unsigned release metadata. The footer reserves space instead of overlapping controls. Phone forms move up and retain scrolling; desktop story and form columns stay aligned. Both themes retain readable contrast, visible download controls, and installation guidance. The phone code-entry and Back controls remain reachable. The sign-in component and authentication logic are unchanged.

| Reviewed view | Accepted change |
| --- | --- |
| 390-light-sign-in | Homepage form moves up above the download footer. |
| 390-dark-sign-in | Same geometry with readable dark-theme controls and guidance. |
| 390-light-sign-in-code | Code entry and Back stay above the footer. |
| 390-dark-sign-in-code | Same code-entry layout in dark mode. |
| 1280-light-sign-in | Story and form columns share the reduced content height above the footer. |
| 1280-dark-sign-in | Same two-column layout and footer in dark mode. |
| 1280-light-sign-in-code | Code entry remains centered within the content area. |
| 1280-dark-sign-in-code | Same centered code-entry layout in dark mode. |

The four Computer settings comparisons remain exact matches. The baseline pin, all earlier reviewed records, token comparisons, and comparator tolerances are unchanged. Only eight additional exact node records were added.

Evidence in the review worktree:

- Before/after pairs: `.context/mac-download/defaults/review/`.
- Full default comparison: `.context/mac-download/defaults-full/`.
- Browser download checks and screenshots: `.context/mac-download-ui/`.
- Privacy footer coexistence: `.context/privacy-policy/`.

Reproduce with `npm run test:mac-download` and `CLIENT_SCREENSHOTS=1 npm run test:client-defaults-ui`. The download suite enables all feature flags and covers actual redirects, attachment filenames, public and signed-in surfaces, release metadata failures, and 320px, 390px, and 1280px layouts in both themes. The defaults suite uses its stock flag-off fixture.
