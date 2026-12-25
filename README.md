# google-health-mcp-worker

A remote [MCP](https://modelcontextprotocol.io) server on Cloudflare Workers that gives Claude
read-only access to your own Google Health data: steps, heart rate, HRV, SpO2, sleep stages,
workouts and more from a Fitbit or Pixel Watch. Add it to claude.ai as a custom connector and ask
Claude about your health in any chat, on the web, desktop or phone.

It is a personal, single-user server. It runs on the Workers free plan, stores none of your
health data, and needs no Google app verification.

> Unofficial. Not affiliated with or endorsed by Google, Fitbit, Anthropic or Cloudflare.

## How it works

```text
Fitbit / Pixel Watch -> Google Health app -> Google cloud
                                               ^ Google Health API v4 (read-only, your refresh token)
this Worker: OAuth server for Claude + MCP server at /mcp
                                               ^ OAuth 2.1 (dynamic client registration, PKCE)
claude.ai custom connector
```

- Claude registers itself and signs in through the Worker. The Worker sends you to Google, keeps
  the Google refresh token inside the OAuth grant (encrypted by
  [`workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)), and hands
  Claude its own token.
- Each tool call reads the Google Health API live. Nothing is cached or stored.
- Claude's access token lives as long as the Google access token behind it, about an hour. When
  Claude refreshes, the Worker refreshes the Google token too. The grant lives 90 days and every
  refresh extends it, so a connector you use at least once a quarter never needs a new sign-in.

Built on Cloudflare's
[remote-mcp-google-oauth](https://github.com/cloudflare/ai/tree/main/demos/remote-mcp-google-oauth)
demo, with Google offline access, token refresh, an owner pin, a redirect allowlist and the
health tools added.

## Tools

All tools are read-only. Dates are civil dates in your own time zone (from your Google Health
settings), end dates are inclusive, and results show local times.

| Tool | Returns | Range limit |
|---|---|---|
| `daily_summary` | per day: steps, distance, floors, calories, active minutes, active zone minutes, heart rate min/avg/max, resting HR, HRV, SpO2, respiratory rate, sleep skin temperature, VO2 max | 31 days |
| `sleep` | sleep sessions with summary and stage totals; `include_stages` adds the timeline | 62 days |
| `exercises` | workouts with metrics summary; `include_splits` adds splits and events | 92 days |
| `exercise_route` | one workout's GPS track: time, latitude, longitude, altitude, distance and heart rate per point, thinned to `max_points` (200 by default) | one workout |
| `heart_rate` | heart rate min/avg/max per window between two local times | 7 days |
| `available_data` | which data types have data in the last N days, and the newest point | 365 days |
| `profile` | profile (age, stride) and settings (time zone, units) | |
| `query_data` | any supported data type, merged across sources (`reconcile`), per source (`list`) or per day (`daily_rollup`), with an optional raw filter | 366 days |

Results are compacted for the model: civil dates and timestamps become local time strings,
int64 strings become numbers and floats are rounded. A night of sleep without stages is under
1 kB.

## Security model

- **Only you.** The Google OAuth client is created in Google's *Personal* mode, so Google refuses
  every account except the one that created it. The Worker also pins the Google account of the
  first sign-in and refuses any other.
- **Only Claude receives codes.** Dynamic client registration is open, because claude.ai needs
  it. To stop a stranger registering a look-alike client that redirects to their own server,
  [`src/policy.ts`](src/policy.ts) accepts only Claude's connector callbacks
  (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`) and
  plain-HTTP loopback for local clients such as Claude Code. Registration, `/authorize` and
  `/callback` all enforce it.
- **Read-only.** Only `googlehealth.*.readonly` scopes are requested.
- **No data at rest.** KV holds OAuth records only. Tokens are stored as hashes, and the Google
  tokens inside each grant are encrypted with a key only the holder of Claude's token can unwrap,
  so a copy of KV alone cannot read them.
- **What others see.** Requests pass through Cloudflare's network. Whatever Claude reads becomes
  part of your chat, under your Claude privacy settings. A GPS track shows where you live if you
  start from home. To keep routes out, untick the location scope at sign-in: only
  `exercise_route` needs it.
- **Kill switch.** Remove the app at [myaccount.google.com/connections](https://myaccount.google.com/connections)
  to cut off every token at once.

Anyone who controls your Cloudflare account or a Workers API token for it can deploy different
code. Keep 2FA on that account.

## Requirements

- Google Health data in your Google account: a Fitbit or Pixel Watch synced with the Google
  Health app (formerly the Fitbit app).
- A personal Google account. With a Google Workspace account, restricted scopes may need your
  admin's approval.
- A Cloudflare account (the free plan is enough) and Node.js 22.23+ or 24.22+, with the
  [Cloudflare CLI](https://developers.cloudflare.com/cf/) (`npm install --global cf`).
- A Claude plan with custom connectors. See
  [Anthropic's connector docs](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities).

## Setup

### 1. Install and configure

```bash
git clone https://github.com/ahbanavi/google-health-mcp-worker.git
cd google-health-mcp-worker
npm ci
cf auth login
cf kv namespaces create --title OAUTH_KV   # note the id it prints
cp cloudflare.config.example.ts cloudflare.config.ts
```

In `cloudflare.config.ts`, set the KV `id`, and in `MCP_RESOURCE` replace `<your-subdomain>` with your
`workers.dev` subdomain. The dashboard shows it under *Workers & Pages*. If you change the Worker
`name`, change it in `MCP_RESOURCE` too. Your server's URL is
`https://<name>.<your-subdomain>.workers.dev`.

### 2. Create the Google OAuth client

1. Signed in as the Google account that holds your health data, open
   `https://console.cloud.google.com/auth/overview/personal?clientType=web`.
2. *Select Project* → *Create a new project*.
3. Name the client, keep *Web application*, and add the authorized redirect URI
   `https://<name>.<your-subdomain>.workers.dev/callback`. Leave *Use this client for an
   AI-powered agent* unticked: the Worker, not an AI client, talks to Google.
4. Accept the policy and *Continue*. Copy the client ID and the client secret. Google shows the
   secret only once.
5. Enable the Health API for the project:
   `https://console.cloud.google.com/apis/library/health.googleapis.com` → *Enable*.
6. Check `https://console.cloud.google.com/auth/audience`: *User type* must read *Personal*.

Personal mode needs no verification and has no 7-day token expiry. An *External* client left in
*Testing* would expire its refresh tokens every 7 days.

### 3. Set secrets and deploy

The first deploy uploads the three secrets with the Worker, from a file you delete afterwards:

```bash
printf 'GOOGLE_CLIENT_ID=%s\nGOOGLE_CLIENT_SECRET=%s\nCOOKIE_ENCRYPTION_KEY=%s\n' \
  '<client-id>' '<client-secret>' "$(openssl rand -hex 32)" > .env.secrets
npm run deploy -- --secrets-file .env.secrets
rm .env.secrets
```

Later deploys keep the secrets: run `npm run deploy` alone. To change one, run
`cf workers secrets update <SECRET_NAME> --worker <name>`.

### 4. Connect Claude

In claude.ai: *Customize* → *Connectors* → *Add* → *Custom* → *Web*. Enter the URL
`https://<name>.<your-subdomain>.workers.dev/mcp`, save, and click *Connect*. Approve the
Worker's page, sign in with Google, and keep every scope ticked on Google's consent screen.

Then ask Claude something like "How did I sleep this week?"

To test from Claude Code instead:

```bash
claude mcp add --transport http google-health https://<name>.<your-subdomain>.workers.dev/mcp
```

## Using other MCP clients

Only Claude's callbacks and loopback can register. To allow another client, add its exact
redirect URI to `CLAUDE_CALLBACKS` in [`src/policy.ts`](src/policy.ts) and deploy again.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Claude says Google refused a read with 403 | A scope was unticked at sign-in. Reconnect and keep every box ticked. |
| Only `exercise_route` gets the 403 | The sign-in predates v0.3.0, which added the location scope. Disconnect the connector and connect it again. |
| A workout has no GPS track | A band without its own GPS, such as the Fitbit Air, records one only when you start the workout in the Google Health app with your phone on you. |
| A tool returns nothing for a time the watch was worn | Data reaches Google only after the Google Health app syncs. Open the app, sync, ask again. |
| "This server belongs to another Google account." | The Worker is pinned to the first account that signed in. To re-pin, delete the `owner:google-sub` key from the KV namespace. |
| "Google returned no refresh token" | Remove the app at myaccount.google.com/connections and connect again. |
| A script gets 403 but curl works | Cloudflare's bot filter on `workers.dev` blocks Python's default `Python-urllib` User-Agent. Send another one. |
| An MCP client cannot register (`access_denied`) | Its redirect URI is not allowed. See [Using other MCP clients](#using-other-mcp-clients). |

Follow the Worker's log with `cf observability tail --worker <name>`.

## Development

```bash
cp .dev.vars.example .dev.vars   # fill in; add http://localhost:8787/callback to the Google client
npm run dev
npm run type-check
```

The data-type registry in [`src/tools.ts`](src/tools.ts) maps each Google Health data type to
its record kind and the operations the API allows. The reference is
[developers.google.com/health/data-types](https://developers.google.com/health/data-types).

## License

[MIT](LICENSE). Includes code from Cloudflare's MIT-licensed
[cloudflare/ai](https://github.com/cloudflare/ai) demos.
