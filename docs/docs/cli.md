# CLI & MCP

`@evex-dev/linejs-cli` provides the `line` binary, JSON output for scripting,
and a two-tool MCP server with webhook-based MCP Events.

```sh
npm install -g @evex-dev/linejs-cli
line auth login
line contacts list
line --json chats list
line mcp
```

## Profiles

Sessions live in `~/.linejs/<profile>.json` and are created with mode `0600`.
The default profile is `default.json`.

```sh
line auth login --profile work
line --profile work chats list
line auth login --profile ./backup.json
```

Override the profile directory with `LINEJS_HOME`, or the default profile with
`LINEJS_PROFILE`. The file contains the auth token and E2EE keys; never commit
it.

`auth login` encrypts the profile with a passphrase (AES-256-GCM under a random
data key wrapped with scrypt; `--no-encrypt` opts out). Unlock it with
`--passphrase-file`, `LINEJS_PROFILE_PASSPHRASE_FILE`, `LINEJS_PROFILE_PASSPHRASE`
or a terminal prompt. `line auth encrypt` converts an existing plain profile,
`line auth rekey` changes the passphrase, and `line auth decrypt --out <file>`
exports a plain copy. `line serve` instead asks for the passphrase in the
browser (see below).

```sh
line auth encrypt
line --passphrase-file /run/secrets/profile-passphrase chats list
```

## Commands and JSON

`line commands --json` lists every command. All read/write commands accept
`--json`; QR codes, PINs, and diagnostics go to stderr so stdout stays valid.
`line listen --json` emits one JSON object per line (NDJSON).

Non-auth commands use the profile cached at login and do not call `getProfile()`
before running. Add `--check-session` when you want to verify the saved token
and refresh the cache; `auth *` commands always perform this check.

The `api` group exposes every public LINEJS service method directly:

```sh
line api services
line api methods talk
line api call talk getProfile --args '{}'
```

A JSON object is passed as one argument and a JSON array is spread into multiple
arguments. This covers low-level APIs that do not have a dedicated command.

## Interactive chat (`line tui`)

`line tui` is LINE in the terminal, laid out like [k9s](https://k9scli.io):

```text
 Account: Me                 <enter> Open     <1> Friends      _     ___ _   _ _____
 MID:     u1234…             </> Filter       <2> Groups      | |   |_ _|  | | ____|
 Profile: default            <:> Command      <3> OpenChat    | |    | ||  | |  _|
 Device:  ANDROIDSECONDARY   <0> All          <?> Help        | |___ | || |  | |___
 Unread:  1 / 42 chats       <ctrl-r> Reload  <ctrl-c> Quit   |_____|___|_| _|_____|
┌──────────────────────────────── Chats(all)[42] ─────────────────────────────────┐
│ NAME                 TYPE      UNREAD LAST         PREVIEW                       │
│ Alicia               friend         1 09:05        yo                            │
│ 家族群組             group            09:00        今晚回家吃飯嗎？              │
└──────────────────────────────────────────────────────────────────────────────────┘
 <chats>                                                     [Alicia] Alicia: yo
```

```sh
line tui                                  # friends and groups
line tui --square                         # also OpenChats
line tui --open "Family" --history 100
```

| Where      | Keys                                                                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anywhere   | `:` command, `?` help, `esc` back/cancel, `ctrl-r` reload, `ctrl-c` or `:q` quit                                                                      |
| Chats      | `j`/`k` or arrows move, `g`/`G` top/bottom, `enter` open, `/` filter, `0`-`3` all/friends/groups/OpenChat                                             |
| Chat       | `i` write, `j`/`k` select a message, `r` reply, `e` react, `d` download media, `u` unsend (yours), `m` mark read, `f` send a file, `esc` back         |
| Writing    | `enter` send, `esc` stop writing, `←`/`→` move, `ctrl-u` clear, `ctrl-w` delete word (pasted text keeps its newlines)                                 |
| `:` prompt | `chats`, `friends`, `groups`, `openchat`, `open <name>`, `file <path>`, `save [path]`, `react <type>`, `read`, `reload`, `help`, `q`; `tab` completes |

New messages arrive live: the table's unread counts update, the open chat
scrolls, and messages from other chats flash in the bottom-right. Your messages
are right-aligned. Text from LINE is stripped of terminal escape sequences, and
CJK/emoji are measured as two columns so tables stay aligned. `--no-color` (or
`NO_COLOR`) switches to a monochrome theme.

When stdin is not a terminal, or with `--plain`, `line tui` uses a
line-by-line prompt instead: type to send, and use `/list`, `/open <n|name>`,
`/reply <#ref> text`, `/react`, `/file`, `/save`, `/read`, `/help`, `/quit`.
That mode accepts piped input, e.g. `printf '/open Family
hello
' | line tui`.

## Web client (`line serve`)

`line serve` runs WingsuitEagle, the web client, as a backend and a frontend. The backend keeps the
LINE session and exposes chats, history, sending, reactions, unsending and
media as a JSON API, with live updates on a Server-Sent Events stream
(`/api/events`). The frontend is a browser app that only renders that data.

```sh
line serve            # open the printed http://127.0.0.1:8787/#token=… URL
line serve --square   # include OpenChat
line serve --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem   # HTTPS
```

The page signs in with the token from the URL fragment and keeps an `HttpOnly`
session cookie. Set `--token` or `LINEJS_WEB_TOKEN` to choose the token
yourself. The server listens on `127.0.0.1` unless you pass `--host`. Anyone
who can reach it and knows the token can use your account.

Traffic between the browser and the backend can be encrypted twice:

- **HTTPS.** `--tls-cert` / `--tls-key` (or `LINEJS_WEB_TLS_CERT` /
  `LINEJS_WEB_TLS_KEY`) take PEM files. Sessions then use a `__Host-` Secure
  cookie.
- **In-page encryption** (on by default). Sign-in is an ECDH P-256 key
  exchange bound to the token, so the token is never sent. After that, every
  API call, picture and live event is sealed with AES-256-GCM, so a proxy that
  terminates TLS only sees ciphertext.

The two layers protect different things. In-page encryption needs HTTPS to
stop an attacker from changing the page itself. Also, browsers only allow
WebCrypto on HTTPS and `localhost`: from another device, serve HTTPS or pass
`--no-app-encryption`.

With an encrypted profile, `line serve` starts locked (`--unlock browser`, the
default). It reads no passphrase file or environment variable; every visit or
reload asks for the token and the profile passphrase, which travels only inside
the in-page encrypted channel. The first correct passphrase connects to LINE.
The page keeps no session key, 5 wrong passphrases within 5 minutes block
unlocking for a while, and Bearer access is off. `--unlock startup` unlocks once
at startup instead and signs in with the token alone.

### MCP endpoint for Codex and Claude Code

`line serve` also serves an MCP endpoint on `127.0.0.1:8788` that uses the
server's LINE session, so the client never sees the profile passphrase. It
accepts nothing until you make a connection in the web client: **Settings → MCP
connections**, give it a name, tick `read` (list chats, read messages without
read receipts, wait for new ones, show pictures) and/or, under Send, `send` (text messages,
react, mark as read) and `send_image` (pictures), pick every chat or some, and press **Create link**. The
link, `http://127.0.0.1:8788/mcp/wse_mcp_…`, is shown once; revoke it there at
any time. Only a hash of each token is stored, next to the profile.

```sh
claude mcp add --transport http line http://127.0.0.1:8788/mcp/wse_mcp_…
```

```toml
# ~/.codex/config.toml
[mcp_servers.line]
url = "http://127.0.0.1:8788/mcp/wse_mcp_…"
```

`--mcp read,send,send_image` (any of them; with `--mcp-token` or `LINEJS_MCP_TOKEN`, and
optionally `--mcp-chats`) adds one fixed connection from the command line;
`--no-mcp-endpoint` turns the endpoint off.

Message text comes from other people and may try to instruct the model; tool
results label it as data. Grant `send` deliberately and keep the client asking
before each send.

## Docker

The repository's `Dockerfile` is a two-stage build. The first stage builds the
types, library and CLI from source and installs the packed packages with
production dependencies only. The second stage is a small `node:24-alpine`
runtime that runs as the `node` user and starts `line tui` by default.

```sh
docker build -t linejs-cli .
docker volume create linejs-data
docker run --rm -it -v linejs-data:/data linejs-cli auth login   # scan the QR once
docker run --rm -it -v linejs-data:/data -e TZ=Asia/Tokyo linejs-cli
docker run --rm -v linejs-data:/data linejs-cli --json chats list
docker run -d -p 127.0.0.1:8787:8787 -v linejs-data:/data \
  -e LINEJS_WEB_TOKEN=change-me-please linejs-cli serve --host 0.0.0.0
docker run -d -p 8787:8787 -v linejs-data:/data -v "$PWD/certs:/certs:ro" \
  -e LINEJS_WEB_TOKEN=change-me-please linejs-cli serve --host 0.0.0.0 \
  --tls-cert /certs/cert.pem --tls-key /certs/key.pem
```

Profiles live in `/data` (`LINEJS_HOME`), so keep that volume private and the
profile encrypted, with its passphrase outside the volume. Use `-it` for
`auth login` and `tui` (they can then ask for the passphrase); `serve` asks for
it in the browser.

## MCP

`line mcp` starts a stdio MCP server with two tools:

- `list_linejs_cli` — enumerate commands, arguments, and options.
- `execute_linejs_cli` — execute an argv array in-process, without a shell.
  `--json` is always enabled, and long-running commands (`listen`, `mcp`) are
  rejected.

```json
{
	"mcpServers": {
		"linejs": {
			"command": "line",
			"args": ["mcp"]
		}
	}
}
```

The MCP server has the same filesystem access as the user running it. Only
connect trusted clients, and keep profile files private.

## MCP Events

`line mcp` advertises `events` in `initialize` and implements the
[webhook delivery extension](https://github.com/modelcontextprotocol/experimental-ext-triggers-events)
that ChatGPT supports:

| Method               | Behaviour                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `events/list`        | describes `line.message.received`, `line.message.edited`, and `line.openchat.message.received` |
| `events/subscribe`   | verifies the callback, creates or refreshes a subscription, returns `refreshBefore`            |
| `events/unsubscribe` | eagerly removes a subscription; idempotent                                                     |

Subscriptions take `chatId` / `from` glob filters and `includeText` (default
`true`). Payloads contain ids, content type, a truncated text preview, and the
timestamp, so the model gets enough to triage an event and can fetch the full
message with a tool.

```jsonc
// events/subscribe
{
	"name": "line.message.received",
	"arguments": { "chatId": "c*", "includeText": false },
	"delivery": {
		"mode": "webhook",
		"url": "https://example.com/mcp/events",
		"secret": "whsec_<base64 of 24-64 random bytes>",
	},
	"ttlMs": 900000,
}
```

Before any event is delivered, the server POSTs a signed
`{"type":"verification","challenge":"…"}` envelope and waits for the endpoint to
echo the challenge with a `2xx` response. Event deliveries are signed with
Standard Webhooks headers (`webhook-id`, `webhook-timestamp`,
`webhook-signature`) plus `X-MCP-Subscription-Id`, retried with exponential
backoff, and give up on `410`/`413`.

Callbacks must be `https` and globally routable. The hostname is resolved and
checked on every delivery attempt, the connection is pinned to the validated
address, and redirects are never followed.

Subscription state is in memory: the default TTL is 15 minutes (1 minute to 1
hour), a `ttlMs: null` request is answered with a finite grant, and `cursor` is
always `null` because LINE messages cannot be replayed.

ChatGPT connects over Streamable HTTP, so run `line mcp` behind a stdio↔HTTP
bridge to use it there. `line mcp --profile work` scopes events to that profile.

## Safety

Prefer QR login for the first session and reuse the saved token afterwards.
Repeated email/password logins can trigger LINE account restrictions. Using
LINEJS may violate LINE's terms of service.
