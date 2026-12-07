# Trading Agent Builder example

[trading-agent-builder.swarm-agent.json](trading-agent-builder.swarm-agent.json) is a complete Swarm Agent File v1. It defines a research bot that designs and backtests trading strategies and posts a weekly performance update as a GitHub issue.

The example includes one skill, two memories, a Monday 09:00 schedule in `Asia/Dubai` (`0 9 * * 1`), and a GitHub new-commit event routine. GitHub is its only connector. Both routines are paused. There are no credentials, live trading connections or account identifiers in the file.

`example-org/strategies` is a placeholder repository. Replace it with your repository in the instructions, brief, routine prompts and both event filter configurations. Review the `main` branch filter and requested GitHub permissions before enabling anything. The commit trigger uses `GITHUB_COMMIT_EVENT`; reconnect GitHub and recreate that subscription using the available trigger configuration in your installation.

## Import through the UI

1. Download the JSON file, or use your local copy from this repository.
2. Sign in to Swarm, open the Bots list and choose **Import agent**.
3. Select the file, review the preview and choose **Import**.
4. Connect GitHub, recreate the event subscription and review both paused routines in the new Bot's settings before enabling them.

Import creates a new Bot. If the name already exists, the new name receives an imported suffix. Importing alone does not run the routines or publish a GitHub issue.

## Import through the API

Run these commands from the repository root. Set `SWARM_BASE_URL` to your Swarm origin and `SWARM_COOKIE_JAR` to the path of a private cookie jar containing your existing signed-in session. Keep the cookie jar local and do not include it in an agent file.

First validate the file and inspect the summary without creating a Bot:

```sh
curl --fail-with-body --silent --show-error \
  --cookie "$SWARM_COOKIE_JAR" \
  --header 'Content-Type: application/json' \
  --data-binary @docs/agent-file/examples/trading-agent-builder.swarm-agent.json \
  "$SWARM_BASE_URL/api/bots/import?preview=1"
```

After reviewing the preview, create the Bot:

```sh
curl --fail-with-body --silent --show-error \
  --cookie "$SWARM_COOKIE_JAR" \
  --header 'Content-Type: application/json' \
  --data-binary @docs/agent-file/examples/trading-agent-builder.swarm-agent.json \
  "$SWARM_BASE_URL/api/bots/import"
```

Both commands use POST because `--data-binary` supplies the request body. Creation returns HTTP 201 and a summary containing the new `botId`, created counts, GitHub connection requirements, paused routine names and event reconnect instructions. Follow the same connection and routine review steps as the UI import.

See the [format guide](../README.md) for archive limits and mappings to other platforms.
