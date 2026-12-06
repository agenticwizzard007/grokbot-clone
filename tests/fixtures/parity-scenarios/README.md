# Parity scenarios (platform harness)

One seeded demo account per scenario, rendered on three platforms: the web app in a headless
browser, the iPhone app in the simulator, and the Mac app's Debug launch smoke. A feature slice
adds **one scenario file** here plus its own checks. It never edits the shared harness files:
`registry.mts`, `helpers.mts`, `seed.mts`, `scripts/apple-screenshot-server.mjs`,
`apple/Swarm/iOS/UITestLaunch.swift`, `apple/SwarmUITests/ParityUITestCase.swift`,
`apple/Swarm/MacParityLaunch.swift`, `scripts/mac-release/unsigned-build.sh` and the
`ios-ci.yml` and `mac-build.yml` workflows.

Everything runs locally: a throwaway SQLite database, a server on `127.0.0.1`, outbound
requests answered with empty JSON. No keys, no network, no real accounts.

## How it fits together

```
tests/fixtures/parity-scenarios/<name>.mts      seed(helpers) -> { fragment, expect }
        |
scripts/apple-screenshot-server.mjs --scenario <name> --info info.json
        |   writes { base, session, scenario, fragment, expect }
        +-- web:  tests/parity-platform-web.mjs        390 and 1280 wide, light and dark
        +-- iOS:  ParityUITestCase subclasses          ios-ci.yml job "parity"
        +-- Mac:  unsigned-build.sh parity-smoke       mac-build.yml job "parity-smoke"
```

Every `.mts` file in this directory except the harness files (and files starting with `_`) is a
scenario. The loader reads the directory, so there is no list to edit. The shared web check, the
iOS CI loop and the Mac smoke each run every scenario whose `platforms` include them.

## 1. Add a scenario (one file)

`tests/fixtures/parity-scenarios/limit-notice.mts`:

```ts
import type { Scenario } from './registry.mts';

export default {
  name: 'limit-notice',            // must equal the file name
  // platforms: ['web', 'mac'],    // optional, default all three (see section 3)
  async seed(h) {
    const { userId } = await h.createUser();   // exactly one signed-in user per scenario
    const bot = h.createBot(userId, { name: 'Research', isPrimary: true });
    h.activateBot(bot.id);
    h.message(bot.id, 'user', 'Summarize the pricing pages.');
    // ...rows the way the agent loop writes them (h.appendRow, h.db)
    return { fragment: h.chatFragment(bot.id), expect: ['Research', 'Your plan limit resets at'] };
  },
} satisfies Scenario;
```

- `fragment` is the hash route the app opens (`bot/<slug>`, `settings/usage`, ...).
- `expect` lists texts that must be visible once the page renders. Keep them short and unique.
- Optional scenario-level `web: { expect, absent?, readySelector?, setup? }` overrides the seed's text
  expectations for the browser only. `absent` texts must not be visible. Use `readySelector` to
  wait for a rendered ready state before asserting absence; native checks keep the seed's `expect`.
  `setup(base)` can connect a local fixture to the demo server and returns its cleanup function.
- Helpers (`helpers.mts`): `createUser`, `createBot`, `activateBot`, `message`, `appendRow`,
  `getBotRow`, `botSlug`, `chatFragment`, `db`, `now`. Write rows the way the server does.
- Seed it by hand: `npm run build -w web && node scripts/apple-screenshot-server.mjs --scenario limit-notice --info .context/limit.json`,
  then open the `base` URL with the `swarm_session` cookie set to `session`.

## 2. Web check

The shared web check already covers the new scenario:

```
npm run test:parity-platform-web                                   # every web scenario
node --import tsx tests/parity-platform-web.mjs --scenario limit-notice
```

It fails when an expected text is not visible at 390 or 1280 wide, light or dark. Screenshots go
to `.context/parity-platform-web/`. A slice that needs more than visible text (a click, a
layout measure) adds its own `tests/<slice>-ui.mjs` that starts the same server with
`--scenario <name>` and reads the info file.

The PAR-56 `connect` and `connect-plan` scenarios run on all three platforms. Web checks
`web/src/components/ModelAccessPrompt.tsx`: “Connect a plan to start chatting”, the explanation,
and the plan/API-key actions with no plan; with a plan it waits for the composer's Claude plan
access label and checks that the prompt is absent. Each scenario runs at 390/1280, light/dark
(eight views). `connect-plan` connects a demo computer bridge that supplies status and a Claude
catalog through the real server routes, so a loading/error state cannot pass as plan access.
Native checks retain their Debug probe expectations. The separate
`node tests/plan-connections-ui.mjs` covers the picker, “Continue with Claude/ChatGPT” login,
disconnect/API fallback, and pairing-secret masking at 320/390/1280, light/dark.

## 3. iOS test (subclass ParityUITestCase)

`apple/SwarmUITests/LimitNoticeParityUITests.swift`:

```swift
import XCTest

final class LimitNoticeParityUITests: ParityUITestCase {
    override var scenario: String { "limit-notice" }

    func testLimitNoticeRenders() throws {
        launchScenario()     // signed in, on the scenario's fragment (or launchScenario(route:))
        assertVisible()      // the scenario's expect list (or assertVisible(["..."]))
    }
}
```

`apple/SwarmUITests` is already a source folder in `project.yml`, so the file needs no project
edit (CI regenerates the project; commit the regenerated `Swarm.xcodeproj` from the
`xcodeproj-regenerated` artifact or `scripts/apple-xcodegen.sh` on a Mac).

The `parity` job in `ios-ci.yml` starts one demo server per scenario and runs every
`ParityUITestCase` subclass against it. Tests whose `scenario` differs from the running one
skip, so each test runs once, against its own scenario. The job fails when a scenario has no
passing iOS test: add one, or set `platforms: ['web', 'mac']` in the scenario.

Locally: start the server, then run the test with `TEST_RUNNER_SWARM_UITEST_SERVER`,
`_SESSION`, `_SCENARIO`, `_FRAGMENT` and `_EXPECT` (a JSON array) from the info file. Without
them the tests skip. Screenshots are kept as test attachments.

## 4. Mac case (one scenario name)

Nothing to write: `scripts/mac-release/unsigned-build.sh parity-smoke` runs every scenario for
mac. It builds the Debug app, starts the demo server with `--scenario <name>`, and launches
the app with the Debug-only hook (`apple/Swarm/MacParityLaunch.swift`), which loads the page,
checks each expected text is in the page's `innerText`, writes `parity-result.json` and
`parity-<name>.png`, and exits non-zero on a miss. To run one scenario on a Mac:

```
npm run build -w web && scripts/mac-release/unsigned-build.sh parity-smoke limit-notice
```

Results go to `.context/mac-parity/<name>/` (or `SWARM_PARITY_OUT`). The hook is compiled only
in Debug macOS builds; `unsigned-build.sh parity-absent` checks the Release binary.

The Mac verification cases (S27, PAR-62) are listed in `scripts/mac-release/parity-summary.mjs`:
limit, steer, waits, strip, jobs, connect (`connect`, `connect-plan`), notify and plan (`plan`,
`plan-accounts`). A full run (no scenario named) fails before the build when one of those
scenarios does not list `mac`, fails when one misses a text or leaves no screenshot, and writes
`parity-summary.json` (the commit, each case and its screenshot) next to the results. In CI the
same table goes to the job summary and the folder is uploaded as `mac-parity-<run>`.

## When the checks run in CI

`ios-ci.yml` job `parity` and `mac-build.yml` job `parity-smoke` are manual-only under owner rule
t243u. Opening or labeling a pull request does not run them. Local commands above provide the
checks without dispatching CI; run a workflow only when the owner explicitly requests it.
