# PurrNet Backend MCP server

Lets an AI assistant (Claude Code, Claude Desktop, Cursor, any MCP client) change a PurrNet Backend project's
configuration: the access policy, stat definitions (leaderboards), publisher data, and read the configuration
and privacy logs. It uses the project's **admin key** (`ak_...`) and can do nothing the admin key cannot: it
never reads or changes a player's data.

## Set up

1. On the PurrNet website, open your project's **API keys** page and create an **admin** key.
2. Add the server to your MCP client's config:

```json
{
  "mcpServers": {
    "purrnet-backend": {
      "command": "npx",
      "args": ["-y", "@purrnet/backend-mcp"],
      "env": { "PURR_ADMIN_KEY": "ak_..." }
    }
  }
}
```

Claude Code: `claude mcp add purrnet-backend --env PURR_ADMIN_KEY=ak_... -- npx -y @purrnet/backend-mcp`

| Env | |
| --- | --- |
| `PURR_ADMIN_KEY` | required, the admin key. A secret (`sk_`) or public (`pk_`) key is refused. |
| `PURR_BACKEND_URL` | default `https://backend.purrnet.dev`. Plain `http` only for `127.0.0.1` or `localhost`. |

Keep the key out of git: put the config in your user settings, not in a file the project commits.

## Using it

Ask in plain words: "hide every `cheat.*` key from players in the editor scope", "add a weekly kills
leaderboard", "set the motd for all our games in production".

- Every tool takes a **scope**. `production` is what live games read. The assistant asks if you did not say.
- **A change to production is shown before it is made.** The assistant gets a preview of what would change and
  should ask you; only then does it apply it. The same goes, in every scope, for a change that deletes
  leaderboard values.
- Every change shows in the project's configuration history as the admin key's.

Requires Node 20 or newer. No dependencies.
