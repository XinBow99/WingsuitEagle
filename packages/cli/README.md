# @evex-dev/linejs-cli

Command-line interface and MCP server for
[LINEJS](https://linejs.evex.land). It exposes the same client, storage,
OpenChat, Album, VOOM, LIFF, Birthday Board, and raw Thrift/REST surfaces as
the library, with a `line` binary and machine-readable `--json` output.

```sh
npm install -g @evex-dev/linejs-cli
# or run without installing:
npx -p @evex-dev/linejs-cli line --help
```

Requires Node.js 22.18+, 24.11+, or 26+.

## Quick start

```sh
# Show the QR code in the terminal and save the session to ~/.linejs/default.json
line auth login

line auth status
line profile get
line contacts list
line chats list
line chats messages c... -n 20
line chats send c... "Hello from linejs"
line tui                       # interactive chat: /list, /open 1, type to send
line listen --square
```

QR codes and PINs are printed to **stderr** so pipelines and `--json` remain
valid. With `--json`, successful results go to stdout and errors are emitted to
stderr as `{"error": {...}}`. The profile file stores the auth token plus LINEJS
internal storage (E2EE keys, refresh token, reqseq) and the last fetched
profile. It is written atomically with mode `0600`.

After login, normal commands reuse the cached profile and do **not** call
`getProfile()`. Pass `--check-session` to verify the token and refresh the cache
first. `auth *` commands still check automatically.

## Profiles

```sh
line auth login --profile work            # ~/.linejs/work.json
line auth login --profile ./backup.json   # ./backup.json
line --profile work contacts list
line auth profiles
line auth logout --yes
```

Resolution rules:

| `--profile` value      | Location                   |
| ---------------------- | -------------------------- |
| omitted                | `~/.linejs/default.json`   |
| `work`                 | `~/.linejs/work.json`      |
| `work.json`            | `~/.linejs/work.json`      |
| `./profiles/work.json` | `<cwd>/profiles/work.json` |
| `/tmp/line.json`       | `/tmp/line.json`           |

`LINEJS_HOME` overrides `~/.linejs`, and `LINEJS_PROFILE` sets the default
profile name/path. Use `--device`, `--app-version`, and `--endpoint` to override
the emulated client without rewriting the profile.

## Authentication

```sh
line auth login                                  # QR (default)
line auth login --qr-format ansi                 # compact|unicode|ansi|ascii|none
line auth login --email me@example.com --password-stdin
line auth login --token "$LINE_TOKEN" --force
line auth login --no-save --json                 # one-off; prints the token
line auth status --verify
line auth token                                  # treat as a secret
```

Passwords are never stored. A new profile refuses to overwrite an existing one
unless `--force` is passed. QR login is the safest first login because it
registers the E2EE key material; token-only logins may lack group E2EE keys.

### Profile encryption

`auth login` encrypts the new profile with a passphrase, asked for before the
QR code appears. The auth token, E2EE keys and account data are sealed with
AES-256-GCM under a random data key; the data key is wrapped with a key derived
from the passphrase (scrypt, N=2^17). Only the profile name stays readable.

```sh
line auth encrypt                                 # encrypt an existing plain profile
line auth rekey                                   # change the passphrase
line auth decrypt --out ./plain.json              # export a decrypted copy (a secret)
line auth decrypt --yes                           # store it as plain JSON again
line auth login --no-encrypt                      # opt out for a new profile
```

Encrypted profiles are unlocked with, in order: `--passphrase-file <path>`,
`LINEJS_PROFILE_PASSPHRASE_FILE`, `LINEJS_PROFILE_PASSPHRASE`, then a prompt in
a terminal. Keep the passphrase away from the profile directory (a Docker
secret, a password manager): next to the profile it protects nothing.
`LINEJS_PROFILE_PASSPHRASE` is visible to `docker inspect` and `/proc`; prefer
the file. `auth profiles` and `auth logout` never need the passphrase.
`line serve` is the exception: by default it asks for the passphrase in the
browser instead (see [Unlocking in the browser](#unlocking-in-the-browser)).

## Global options

| Option                    | Description                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--json`                  | Print the result as JSON; streaming commands use NDJSON.                                                                                         |
| `--check-session`         | Verify the token with `getProfile()` and refresh the cached profile. Auth commands always do this; others use the cache unless this flag is set. |
| `--profile <name\|path>`  | Select the profile file.                                                                                                                         |
| `--device <device>`       | `DESKTOPWIN`, `DESKTOPMAC`, `ANDROID`, `ANDROIDSECONDARY`, `IOS`, `IOSIPAD`, `WATCHOS`, `WEAROS`.                                                |
| `--app-version <version>` | Emulated LINE app version.                                                                                                                       |
| `--endpoint <host>`       | LEGY endpoint override.                                                                                                                          |
| `--timeout <ms>`          | Request timeout (default 30000).                                                                                                                 |
| `--verbose`, `-v`         | Write LINEJS request logs to stderr.                                                                                                             |
| `--no-color`              | Disable ANSI colors.                                                                                                                             |
| `--help`, `-h`            | Command help.                                                                                                                                    |
| `--version`               | CLI version.                                                                                                                                     |

Run `line commands` or `line commands --json` for the full command list.
`line help <command>` prints usage, options, and examples.

## Commands

- **auth**: `login`, `status`, `token`, `logout`, `profiles`
- **profile**: `get`, `update`, `image`, `background` (`get` uses the cached profile; add `--check-session` for a fresh `getProfile()`)
- **contacts**: `list`, `get`, `add`, `search`, `rename`, `favorite`, `mute`,
  `hide`, `calendar`, `block`, `unblock`, `blocked`
- **chats**: `list`, `get`, `messages`, `send`, `send-media`, `compact`,
  `create`, `invite`, `kick`, `leave`, `rename`, `bgm get`, `bgm set`
- **messages**: `react`, `cancel-reaction`, `unsend`, `read`, `reply`, `show`,
  `pin`, `data`
- **square**: `list`, `get`, `chats`, `chat-get`, `chat-members`,
  `chat-send`, `chat-media`, `chat-rename`, `chat-invite`, `chat-leave`,
  `join`, `leave`, `create`, `rename`, `search`, `events`, `react`,
  `message-reply`, `message-read`, `message-unsend`, `message-destroy`, `message-data`
- **timeline** / **note**: `post`, `list`, `get`, `update`, `delete`, `share`,
  `like`, `comment`; `timeline upload`
- **moa**: `albums`, `photos`, `download`
- **media**: `upload`, `download`, `object`
- **call**: `route`, `group-route`, `group`, `url list|create|get|update|delete`,
  `join`, `invite`, `kick` (control plane only; media transport is not exposed)
- **liff**: `token`, `view`, `share`, `share-text`
- **voom**: `token`, `feed`, `status`, `call`
- **birthday**: `board-id`, `board`, `cards`, `celebrations`, `likes`,
  `templates`, `create`, `update`, `delete`, `delete-board`, `permission`,
  `like`, `unlike`, `celebrate`, `cancel-celebration`, `report`
- **storage**: `list`, `get`, `set`, `delete`, `clear`, `export`
- **api**: `services`, `methods`, `call` — raw access to every public LINEJS
  service method
- **listen**: stream talk/OpenChat events
- **tui**: interactive chat client (LINE in the terminal)
- **mcp**: run the MCP server over stdio

Examples:

```sh
line chats send-media u... ./photo.jpg
line messages react 123456789 NICE
line square chat-send m... "hello"
line square events m... -n 50
line timeline post c... "Hello Note"
line media upload ./file.pdf --to c... --type file
line storage get reqseq
line --json contacts list | jq '.contacts[].displayName'
```

### Raw API bridge

Every public method on `client`, `client.base`, and its services (`talk`,
`square`, `relation`, `call`, `liff`, `moa`, `timeline`, `obs`, `e2ee`, …) is
available. A JSON object is passed as one argument; a JSON array is spread as
multiple arguments.

```sh
line api services
line api methods talk
line api call talk getProfile --args '{}'
line api call square getSquare --args '{"squareMid":"s..."}'
line api call call acquireGroupCallRoute --args '{"chatMid":"c...","mediaType":"AUDIO"}'
line api call obs downloadObjectForService \
  --args '[{"obsPath":"talk/m/...","oid":"..."}]' --out ./file.bin
```

Use `line api methods <service>` to discover method names. This is the escape
hatch for newer APIs that do not have a dedicated command yet.

### Listening

```sh
line listen                    # talk messages
line listen --square           # OpenChat events
line listen --json --duration 60
line listen --events --count 5
```

With `--json`, each event is one JSON line (NDJSON), followed by a summary
object. Press Ctrl+C to stop.

## Interactive chat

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

## Web client

`line serve` runs **WingsuitEagle**, the web client, split in two. The **backend** owns the LINE session:
it loads chats, listens for messages, sends, reacts, unsends and downloads
media. The **frontend** is a small browser app (plain HTML/CSS/JS, no build
step, in `web/`) that only displays what the backend returns.

```sh
line serve                     # prints http://127.0.0.1:8787/#token=…
line serve --square --port 9000
line serve --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem
```

Open the printed URL. The token travels in the URL fragment, which the browser
never sends to a server; the page signs in with it, removes it from the address
bar, and keeps an `HttpOnly`, `SameSite=Strict` session cookie. With
`--token` / `LINEJS_WEB_TOKEN` the token is not printed, and the page asks for
it instead.

### Encryption

There are two layers, and they work independently:

1. **HTTPS.** `--tls-cert` / `--tls-key` (or `LINEJS_WEB_TLS_CERT` /
   `LINEJS_WEB_TLS_KEY`) take PEM files, and the server then speaks only
   HTTPS (TLS 1.2+). The session cookie becomes `__Host-…; Secure`, and HSTS
   is sent when the page is opened by host name. Any certificate works:
   [mkcert](https://github.com/FiloSottile/mkcert) for a home network, Let's
   Encrypt for a real domain, or a quick self-signed one:
   `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 365 -subj /CN=localhost -keyout key.pem -out cert.pem`.
2. **In-page encryption.** This is on by default; `--no-app-encryption`
   turns it off.
   - Sign-in is an ECDH P-256 key exchange whose session key is also derived
     from the token (HKDF-SHA256). Both sides then prove they hold that key.
     So the token is never sent, and a server that does not know it cannot
     finish the sign-in.
   - After that, every API call is one AES-256-GCM sealed `POST /api/rpc`.
     The method, path, headers and body travel inside it, together with a
     replay-checked sequence number. Live events arrive as sealed `secure`
     frames.
   - Pictures and stickers are decrypted into `blob:` URLs. Videos load when
     you click them.
   - The session key is kept in IndexedDB as a non-extractable `CryptoKey`,
     so a reload keeps you signed in. Signing out deletes it. When the
     profile is unlocked in the browser, the key is not stored at all.

What each layer is for:

- **HTTPS** protects the connection, including the JavaScript that does the
  in-page encryption.
- **In-page encryption** protects your data where TLS ends early. A reverse
  proxy, tunnel or company proxy that terminates TLS only sees ciphertext, and
  never sees the token. It cannot protect against an attacker who can change
  the page itself: without HTTPS, an active attacker could serve modified
  JavaScript.

Browsers only offer WebCrypto on HTTPS pages and on `localhost`. To open a
plain-HTTP server from another device, serve HTTPS instead, or turn in-page
encryption off with `--no-app-encryption`. `line serve` warns when it binds a
network address without TLS.

### Unlocking in the browser

When the profile is encrypted, `line serve` defaults to `--unlock browser`:

- Nothing secret is read at startup: no passphrase file and no passphrase
  environment variable (if one is set, the server prints a note that it is
  ignored). The server starts locked and does not connect to LINE yet.
- Every visit or reload asks for the token and the profile passphrase. The
  first correct passphrase opens the profile and connects to LINE; later ones
  are checked against the unlocked key.
- The passphrase travels only inside the in-page encrypted channel
  (`POST /api/unlock`). The page does not store the session key, and it ends
  the server session when it is closed or reloaded. Routes answer `423` until
  the session has unlocked.
- After 5 wrong passphrases within 5 minutes, unlocking answers `429` for a
  while.
- Bearer access is off, and `--no-app-encryption` is refused.

`--unlock startup` restores the older behaviour: the profile is unlocked once
at startup (`--passphrase-file`, the environment or a prompt), and sign-in
needs only the token.

### API

The API routes are listed below. With in-page encryption the browser only
reaches them through `POST /api/rpc`. Scripts can call them directly with
`Authorization: Bearer <token>`, over HTTPS, or over plain HTTP when
`--no-app-encryption` is set; not when the profile is unlocked in the browser.

| Method and path                     | Purpose                                                          |
| ----------------------------------- | ---------------------------------------------------------------- |
| `GET /api/state`                    | Your profile, the reactions, and every chat with unread counts   |
| `GET /api/events`                   | Server-Sent Events: `message`, `conversation`, `removed`, `call` |
| `GET /api/chats/:mid/messages`      | History (loaded from LINE on first use; `?refresh` reloads)      |
| `POST /api/chats/:mid/messages`     | `{ "text": "…", "replyTo": <ref> }`                              |
| `POST /api/chats/:mid/media`        | Raw file body, `Content-Type` and `X-Filename` headers           |
| `POST /api/chats/:mid/read`         | Mark read                                                        |
| `POST /api/messages/:ref/reactions` | `{ "type": "NICE" }`                                             |
| `DELETE /api/messages/:ref`         | Unsend one of your messages                                      |
| `GET /api/messages/:ref/media`      | Media bytes (`?download` forces a download)                      |
| `GET /api/stickers/:id`             | Sticker image from LINE's CDN, cached (`?animated` for APNG)     |

Messages written in Markdown (HackMD flavour: line breaks kept, tables, task
lists, `==mark==`, fenced code, `$math$` and `$$display math$$`) are laid out;
other messages show exactly as before. The parser (`web/markdown.js`) builds
DOM nodes, never HTML strings, links are http(s)/mailto only and show their
real host, and image syntax becomes a link. KaTeX and highlight.js are loaded
from `/vendor/` the first time a message needs them; they come from this
package's dependencies, and without them math and code stay plain text.
Pictures and videos open in a full-screen viewer (close at the top left;
arrows, ←/→ or a swipe step through the chat's media and wrap around).

The frontend follows the system light/dark preference. Enter sends (IME-safe:
the Enter that confirms Chinese or Japanese input does not), Shift+Enter adds a
line, `/` searches chats, Alt+↑/↓ switches chats, and files can be dropped on
the thread. Every response carries a strict CSP with Trusted Types; media from
other users is served sandboxed, and only common image, video and audio types
are shown inline. Requests from other sites, including other localhost ports,
are refused through Fetch Metadata and `Origin` checks. The server binds to
`127.0.0.1` by default. Whoever can reach it and has the token can read and
send your messages, so serve HTTPS before you expose it beyond your machine.

### MCP endpoint (Codex, Claude Code)

`line serve` also serves an MCP endpoint (Streamable HTTP, JSON responses) on
`127.0.0.1:8788`. It uses the server's LINE session, so MCP clients never
handle the profile passphrase: while the profile is locked, every tool answers
that a browser has to unlock it first. It accepts nothing until you make a
connection.

Connections work like Discord bot tokens. In the web client open **Settings →
MCP connections**, name the connection, tick what it may do (read, send) and
which chats it may use (every chat, or the ones you pick), and press **Create
link**. The page shows the link `http://127.0.0.1:8788/mcp/wse_mcp_…` once,
with setups to paste into Claude Code, Codex and other clients. Each connection
has its own token and "last used" time; **Revoke** (pressed twice) cuts it off
at once. Only a SHA-256 of each token is kept, in a file next to the profile
(`default.json` → `default.mcp.json`), so connections survive restarts.
`--no-mcp-endpoint` turns the endpoint off.

| Scope        | Tools                                                                                                           |
| ------------ | --------------------------------------------------------------------------------------------------------------- |
| always       | `line_status`                                                                                                   |
| `read`       | `line_list_chats`, `line_read_messages` (no read receipt), `line_wait_for_messages`, `line_view_image`          |
| `send`       | `line_send_message`, `line_react`, `line_mark_read` (annotated `readOnlyHint: false`, so clients can ask)       |
| `send_image` | `line_send_image`: a PNG, JPEG, GIF or WebP picture of at most 5 MB, in base64; its type is read from its bytes |

```sh
claude mcp add --transport http line http://127.0.0.1:8788/mcp/wse_mcp_…
```

```toml
# ~/.codex/config.toml
[mcp_servers.line]
url = "http://127.0.0.1:8788/mcp/wse_mcp_…"
```

- The token can also go in an `Authorization: Bearer` header, to
  `http://127.0.0.1:8788/mcp`.
- `--mcp <scopes>` adds one more connection from the command line, with the
  token from `--mcp-token` or `LINEJS_MCP_TOKEN` (else a random one is
  printed); it must differ from the browser token. Settings lists it but cannot
  revoke it. `--mcp-chats` limits it to chat ids or exact chat names, resolved
  once when the profile is unlocked; a name shared by several chats is refused.

  ```sh
  LINEJS_MCP_TOKEN=a-long-random-secret line serve --mcp read,send --mcp-chats Family
  ```

- `--mcp-host` / `--mcp-port` bind the endpoint (default `127.0.0.1:8788`). It
  is plain HTTP: in Docker bind `0.0.0.0` and publish the same port on the
  host's loopback, `-p 127.0.0.1:8788:8788`, so the links point at it.
- Requests with an `Origin` header (browsers) or a `Host` that is neither
  `localhost` nor an IP address (DNS rebinding) are refused. Sends, reactions
  and read receipts are limited to 20 a minute and logged without their text.
- Results that carry message text say it was written by other people and must
  be treated as data, not instructions. That does not make prompt injection
  impossible: grant `send` deliberately and keep your client asking before
  each send.

## Docker

The repository root has a two-stage `Dockerfile`: a `node:24-bookworm-slim`
builder compiles `@evex-dev/linejs-types`, `@evex-dev/linejs` and this CLI,
packs them as they would be published, and installs the tarballs with
production dependencies only; the `node:24-alpine` runtime copies just that
install, runs as `node` under `tini`, and starts `line tui` by default.

```sh
docker build -t linejs-cli .
docker run --rm -it -v linejs-data:/data linejs-cli auth login   # QR login, once
docker run --rm -it -v linejs-data:/data -e TZ=Asia/Tokyo linejs-cli
docker run --rm -v linejs-data:/data linejs-cli --json contacts list
# web client: backend in the container, frontend in your browser; the
# container holds no passphrase, and every visit unlocks the profile
docker run -d --name line-web -p 127.0.0.1:8787:8787 -v linejs-data:/data \
  -e LINEJS_WEB_TOKEN=change-me-please linejs-cli serve --host 0.0.0.0
# the same over HTTPS, with cert.pem and key.pem in ./certs
docker run -d --name line-web -p 8787:8787 -v linejs-data:/data \
  -v "$PWD/certs:/certs:ro" -e LINEJS_WEB_TOKEN=change-me-please \
  -e LINEJS_WEB_TLS_CERT=/certs/cert.pem -e LINEJS_WEB_TLS_KEY=/certs/key.pem \
  linejs-cli serve --host 0.0.0.0
```

`LINEJS_HOME` is `/data` inside the image, so the volume holds the auth token
and E2EE keys: keep it private, and keep the profile encrypted (see Profile
encryption) with its passphrase outside the volume. Interactive commands need
`-it`; with `-it` they can also ask for the passphrase. `serve` asks for it in
the browser, so a restarted container is locked until someone signs in.

## MCP server

```sh
line mcp
```

The stdio server exposes two tools:

- `list_linejs_cli` — lists every command with arguments, options, category,
  and whether it is MCP-executable.
- `execute_linejs_cli` — receives an argv array (without the leading `line`)
  and executes the CLI **in-process, without a shell**. `--json` is forced and
  long-running commands (`listen`, `mcp`) are rejected.

Example client configuration:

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

or with npx:

```json
{
	"mcpServers": {
		"linejs": {
			"command": "npx",
			"args": ["-y", "-p", "@evex-dev/linejs-cli", "line", "mcp"]
		}
	}
}
```

To give an AI client chat access without exposing the CLI or the profile
passphrase, prefer the narrower [MCP endpoint of `line serve`](#mcp-endpoint-codex-claude-code).

The MCP process runs with the same filesystem permissions as your user. Keep
the profile secret; `execute_linejs_cli` can call any non-long-running CLI
command, including `api call`. Log in from a terminal before exposing the
server: QR/PIN prompts produced during a tool call are only returned when that
call finishes, so interactive login is awkward over MCP.

### MCP Events (webhooks)

The server also implements the [MCP Events](https://github.com/modelcontextprotocol/experimental-ext-triggers-events)
webhook extension that ChatGPT consumes. It advertises `events` in the
`initialize` capabilities and answers `events/list`, `events/subscribe`, and
`events/unsubscribe` on the same stdio connection.

Available events (`delivery: ["webhook"]`):

| Event                            | Fires when                                    |
| -------------------------------- | --------------------------------------------- |
| `line.message.received`          | a talk message arrives in a 1:1 or group chat |
| `line.message.edited`            | a visible talk message is edited              |
| `line.openchat.message.received` | a message arrives in an OpenChat room         |

Subscription arguments are `chatId` and `from` (glob patterns) plus
`includeText` (default `true`). Payloads stay small on purpose: `messageId`,
`chatId`, `from`, `contentType`, a whitespace-collapsed text preview of at most
400 characters, and `receivedAt`/`updatedAt`. Disable `includeText` to keep
user-authored text out of the webhook entirely.

Lifecycle and delivery:

- `events/subscribe` requires a `whsec_` signing secret (24–64 random bytes,
  base64) and an `https` callback URL. The server first POSTs a signed
  `{"type":"verification","challenge":"…"}` envelope and activates delivery only
  when the endpoint echoes the challenge in a `2xx` response.
- Deliveries use Standard Webhooks headers (`webhook-id`, `webhook-timestamp`,
  `webhook-signature`) plus `X-MCP-Subscription-Id`, signed with
  HMAC-SHA256 over `id.timestamp.body`. Retries use exponential backoff, and
  `410`/`413` are final.
- Subscriptions are keyed on `(profile, callback URL, event name, arguments)`,
  so `events/subscribe` doubles as the refresh call. The granted TTL is 15
  minutes by default (min 1 minute, max 1 hour); `ttlMs: null` is answered with
  a finite grant because subscription state is in memory only. Expired or
  suspended subscriptions and their `deliveryStatus` are reported on refresh.
- Callback URLs are resolved and validated on every attempt. `http`, embedded
  credentials, redirects, and non-public addresses (loopback, RFC 1918, link
  local, ULA, multicast, …) are rejected.
- Events are not replayable: `cursor` is always `null`. If the listener or the
  MCP process restarts, events from the gap are gone.

ChatGPT talks to remote servers over Streamable HTTP, while `line mcp` speaks
stdio. Put the process behind a stdio↔HTTP bridge if you want ChatGPT to
connect directly; `line mcp --profile work` scopes the events to that profile.

## Security

- `~/.linejs/*.json` contains an auth token and E2EE key material. Never commit
  or share it. The CLI creates the directory with mode `0700` and files with
  `0600`, but you should still protect backups.
- Prefer QR login for the first session and token reuse afterwards. Repeated
  email/password logins can trigger LINE account restrictions.
- `line auth token` and `line storage list --values` print secrets.
- Using LINEJS may violate LINE's terms of service and can lead to account
  restrictions. Use at your own risk.
- Do not run the MCP server for untrusted clients.

## Development

```sh
pnpm install
pnpm line --help                       # run the CLI from the repository root via tsx
pnpm --filter @evex-dev/linejs-cli run build
pnpm --filter @evex-dev/linejs-cli run typecheck
pnpm --filter @evex-dev/linejs-cli test
```

The built binary is `packages/cli/dist/line.mjs` and is published as `line`.
