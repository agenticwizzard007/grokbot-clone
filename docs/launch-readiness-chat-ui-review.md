# Launch readiness chat UI review

The baseline remains pinned to `424ec86978a697c723c3526b52ed0be73674ccdc`. The review records exact rectangles for the chat-7 fix; it changes no token, style, content-node or navigation comparison tolerance.

The layout fixture opens Coordinator while Research is still being configured. The old transcript incorrectly pins Research's setup card in Coordinator's chat. Removing that card shortens the transcript and restores its normal empty or bottom-aligned position. Setup remains available inside Research's own chat, covered by the central setup and workflow browser tests.

Review scope is `chat`, `chat-empty`, `chat-approval`, `chat-declined`, `chat-voice` and `chat-error` at 390 and 1280 pixels in light and dark themes. Before and after images are retained under `.context/chat-ui-review/` in the audit worktree.

- Empty and voice chats: the foreign card disappears and the empty-state content centers in the available height. The composer and connection notice remain in place.
- Approval and declined chats: removing the trailing foreign card reduces the transcript height. Existing approval content retains its size and styling; a jump-to-latest control disappears where scrolling is no longer necessary.
- Error chats: the foreign card disappears and the shorter conversation returns to its normal alignment. The connection and retry controls retain their styling and behavior.

The harness now waits for lazy route skeletons and plain loading statuses to disappear, lets the route start its effects, then waits for local data requests before measuring. The old ordering could finish its request check before a nested settings panel started loading. These captures are recaptured from the same pinned commit. Review expectations are excluded from the capture fingerprint because they affect only comparison; capture code and the rest of the baseline specification remain fingerprinted.
