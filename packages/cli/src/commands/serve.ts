import { readFile } from "node:fs/promises";
import type { CommandSpec } from "../command.ts";
import { CliError, errorMessage, UsageError } from "../errors.ts";
import { PASSPHRASE_ENV, PASSPHRASE_FILE_ENV } from "../profile-passphrase.ts";
import { inspectProfile } from "../profile-store.ts";
import { connectionsPath, McpConnectionStore } from "../server/mcp-connections.ts";
import {
	McpEndpoint,
	type McpScope,
	mcpToolNames,
	parseMcpScopes,
} from "../server/mcp-endpoint.ts";
import {
	generateToken,
	loadWebAssets,
	WebServer,
	type WebServerOptions,
} from "../server/web-server.ts";
import { connect, type ConnectedSession, withClient } from "../session.ts";
import { ChatService } from "../tui/service.ts";
import { VERSION } from "../version.ts";

const TOKEN_ENV = "LINEJS_WEB_TOKEN";
const CERT_ENV = "LINEJS_WEB_TLS_CERT";
const KEY_ENV = "LINEJS_WEB_TLS_KEY";
const MCP_TOKEN_ENV = "LINEJS_MCP_TOKEN";

/** Addresses only this machine can reach. */
export function isLoopback(host: string): boolean {
	return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

async function readPem(path: string, flag: string): Promise<Buffer> {
	try {
		return await readFile(path);
	} catch (error) {
		throw new UsageError(`Cannot read ${flag} file ${path}: ${errorMessage(error)}`);
	}
}

const serveCommand: CommandSpec = {
	name: "serve",
	summary:
		"Run WingsuitEagle, the web client: a backend that talks to LINE and a browser frontend.",
	description: `The backend keeps the LINE session, loads chats, listens for messages, and exposes them as a JSON API with a Server-Sent Events stream. The browser frontend it serves only displays that data. Open the printed URL; it carries the token in the fragment, which never reaches the server. Traffic can be protected twice: --tls-cert and --tls-key serve HTTPS, and by default the page also encrypts every API call, picture and live event itself (an ECDH P-256 key exchange bound to the token, then AES-256-GCM), so the token is never sent and a proxy that terminates TLS still only sees ciphertext. Browsers only allow that encryption on HTTPS or localhost: serve HTTPS when the page is opened from another device, or pass --no-app-encryption. Set --token or ${TOKEN_ENV} to choose the token yourself (it is then not printed). The server binds to 127.0.0.1 by default; anyone who can reach it and knows the token can read and send your messages.`,
	category: "Interactive",
	options: [
		{
			name: "host",
			type: "string",
			valueName: "address",
			description: "Address to bind (default 127.0.0.1; use 0.0.0.0 inside Docker).",
		},
		{
			name: "port",
			type: "number",
			valueName: "n",
			description: "Port to listen on (default 8787; 0 picks a free port).",
		},
		{
			name: "token",
			type: "string",
			valueName: "secret",
			description: `Sign-in token for the browser (default: $${TOKEN_ENV}, else a random one).`,
		},
		{
			name: "tls-cert",
			type: "string",
			valueName: "file",
			description: `Serve HTTPS with this PEM certificate chain (default: $${CERT_ENV}).`,
		},
		{
			name: "tls-key",
			type: "string",
			valueName: "file",
			description: `Private key for --tls-cert, PEM (default: $${KEY_ENV}).`,
		},
		{
			name: "app-encryption",
			type: "boolean",
			description:
				"Encrypt API calls and events inside the page as well (default). Use --no-app-encryption to rely on HTTPS alone.",
		},
		{
			name: "unlock",
			type: "string",
			valueName: "mode",
			choices: ["browser", "startup"],
			description:
				"How an encrypted profile is unlocked. browser (the default for encrypted profiles): the server starts locked, every browser sign-in must send the profile passphrase through the encrypted channel, and nothing secret is read from disk or the environment. startup: unlock once when the server starts (--passphrase-file, LINEJS_PROFILE_PASSPHRASE_FILE, LINEJS_PROFILE_PASSPHRASE or a prompt) and sign in with the token alone.",
		},
		{
			name: "square",
			type: "boolean",
			description: "Also load OpenChat rooms and receive their messages.",
		},
		{
			name: "history",
			type: "number",
			valueName: "n",
			description: "Messages loaded when a chat is first opened (default 50, max 200).",
		},
		{
			name: "e2ee",
			type: "boolean",
			description:
				"Send talk messages with end-to-end encryption (default). Use --no-e2ee to disable.",
		},
		{
			name: "mcp-endpoint",
			type: "boolean",
			description:
				"Serve the MCP endpoint for Codex, Claude Code and other MCP clients (default). It uses this server's LINE session and answers only tokens of connections made in the web client's Settings (or with --mcp). Use --no-mcp-endpoint to turn it off.",
		},
		{
			name: "mcp",
			type: "string",
			valueName: "scopes",
			description:
				"Also accept one connection set up on the command line, with the token from --mcp-token or LINEJS_MCP_TOKEN: comma-separated scopes: read (list chats, read messages, wait for new ones, view pictures), send (send text messages, react, mark as read), send_image (send pictures).",
		},
		{
			name: "mcp-port",
			type: "number",
			valueName: "n",
			description: "Port of the MCP endpoint (default 8788). It serves plain HTTP at /mcp/<token>.",
		},
		{
			name: "mcp-host",
			type: "string",
			valueName: "address",
			description:
				"Address the MCP endpoint binds (default 127.0.0.1; inside Docker use 0.0.0.0 and publish the port on 127.0.0.1 only).",
		},
		{
			name: "mcp-token",
			type: "string",
			valueName: "secret",
			description: `Token of the --mcp connection (default: ${MCP_TOKEN_ENV}, else a random one that is printed).`,
		},
		{
			name: "mcp-chats",
			type: "string",
			valueName: "list",
			description:
				"Comma-separated chat ids or exact chat names the --mcp connection may use (default: every chat). Names are matched once, when the profile is unlocked.",
		},
	],
	examples: [
		"line serve",
		"line serve --port 9000 --square",
		"line serve --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem",
		"line serve --no-mcp-endpoint",
		"LINEJS_MCP_TOKEN=a-long-secret line serve --mcp read,send --mcp-chats Family",
		`${TOKEN_ENV}=change-me line serve --host 0.0.0.0`,
	],
	auth: true,
	longRunning: true,
	mcp: false,
	silent: true,
	async run(context) {
		const host = context.getString("host") ?? "127.0.0.1";
		const port = context.getNumber("port") ?? 8787;
		if (!Number.isInteger(port) || port < 0 || port > 65_535) {
			throw new UsageError("--port must be an integer from 0 to 65535");
		}
		const historySize = context.getNumber("history") ?? 50;
		if (!Number.isInteger(historySize) || historySize <= 0 || historySize > 200) {
			throw new UsageError("--history must be an integer from 1 to 200");
		}
		const configured = context.getString("token") ?? context.settings.env[TOKEN_ENV];
		if (configured !== undefined && configured.length < 12) {
			throw new UsageError("The web token must be at least 12 characters long.");
		}
		const token = configured || generateToken();
		const certPath = context.getString("tls-cert") ?? context.settings.env[CERT_ENV];
		const keyPath = context.getString("tls-key") ?? context.settings.env[KEY_ENV];
		if (Boolean(certPath) !== Boolean(keyPath)) {
			throw new UsageError("--tls-cert and --tls-key must be given together.");
		}
		const tls =
			certPath && keyPath
				? {
						cert: await readPem(certPath, "--tls-cert"),
						key: await readPem(keyPath, "--tls-key"),
					}
				: undefined;
		const appEncryption = context.getBool("app-encryption", true);
		const assets = await loadWebAssets();

		const mcpEndpoint = context.getBool("mcp-endpoint", true);
		const mcpPort = context.getNumber("mcp-port") ?? 8788;
		if (!Number.isInteger(mcpPort) || mcpPort < 0 || mcpPort > 65_535) {
			throw new UsageError("--mcp-port must be an integer from 0 to 65535");
		}
		const mcpHost = context.getString("mcp-host") ?? "127.0.0.1";
		/** The connection --mcp sets up, next to those made in the settings page. */
		let fixedMcp: { scopes: Set<McpScope>; token: string; chats?: string[] } | undefined;
		const mcpScopes = context.getString("mcp");
		if (mcpScopes !== undefined) {
			if (!mcpEndpoint)
				throw new UsageError("--mcp needs the MCP endpoint; drop --no-mcp-endpoint.");
			let scopes: Set<McpScope>;
			try {
				scopes = parseMcpScopes(mcpScopes);
			} catch (error) {
				throw new UsageError(errorMessage(error));
			}
			const mcpToken = context.getString("mcp-token") ?? context.settings.env[MCP_TOKEN_ENV];
			if (mcpToken !== undefined && mcpToken.length < 12) {
				throw new UsageError("The MCP token must be at least 12 characters long.");
			}
			if (mcpToken !== undefined && mcpToken === token) {
				throw new UsageError("Use a different token for MCP than for the browser.");
			}
			const chats = context
				.getString("mcp-chats")
				?.split(",")
				.map((chat) => chat.trim())
				.filter(Boolean);
			if (chats && !chats.length) throw new UsageError("--mcp-chats lists no chats.");
			fixedMcp = { scopes, token: mcpToken || generateToken(), ...(chats ? { chats } : {}) };
		} else {
			for (const name of ["mcp-token", "mcp-chats"]) {
				if (context.getString(name) !== undefined) {
					throw new UsageError(`--${name} needs --mcp read, --mcp send or --mcp read,send.`);
				}
			}
		}
		const mcpStore = new McpConnectionStore(connectionsPath(context.settings.profile.path));
		try {
			await mcpStore.load();
		} catch (error) {
			context.output.writeErrLine(`Cannot read the MCP connections: ${errorMessage(error)}`);
		}
		if (fixedMcp) mcpStore.setFixed(fixedMcp.token, fixedMcp.scopes, fixedMcp.chats);

		const header = await inspectProfile(
			context.settings.profile.path,
			context.settings.profile.name,
		);
		const requested = context.getString("unlock");
		const unlockMode = requested ?? (header?.encrypted ? "browser" : "startup");
		if (unlockMode === "browser") {
			if (!header?.encrypted) {
				throw new UsageError(
					"--unlock browser needs an encrypted profile; run `line auth encrypt` first.",
				);
			}
			if (!appEncryption) {
				throw new UsageError(
					"Unlocking the profile in the browser needs in-page encryption: drop --no-app-encryption, or pass --unlock startup.",
				);
			}
		}

		const loadService = async (session: ConnectedSession): Promise<ChatService> => {
			const service = new ChatService(session, {
				square: context.getBool("square", false),
				e2ee: context.getBool("e2ee", true),
				cwd: context.settings.cwd,
			});
			const warnings = await service.load();
			for (const warning of warnings) context.output.writeErrLine(warning);
			return service;
		};

		const serveUntilStopped = async (
			server: WebServer,
			profile: "encrypted" | "plain JSON",
		): Promise<{ ok: true }> => {
			const address = await server.listen(port, host);
			let endpoint: McpEndpoint | undefined;
			let mcpUrl: string | undefined;
			let mcpProblem: string | undefined;
			if (mcpEndpoint) {
				endpoint = new McpEndpoint({
					bridge: server,
					authenticate: (secret) => mcpStore.authenticate(secret),
					version: VERSION,
					audit: (line) => context.output.writeErrLine(`[${new Date().toISOString()}] ${line}`),
				});
				try {
					const mcpAddress = await endpoint.listen(mcpPort, mcpHost);
					const shown =
						mcpHost === "0.0.0.0" || mcpHost === "::"
							? "127.0.0.1"
							: mcpHost.includes(":")
								? `[${mcpHost}]`
								: mcpHost;
					mcpUrl = `http://${shown}:${mcpAddress.port}/mcp`;
				} catch (error) {
					await endpoint.close();
					endpoint = undefined;
					if (fixedMcp) {
						await server.close();
						throw new CliError("USAGE", `Cannot start the MCP endpoint: ${errorMessage(error)}`);
					}
					// Another server may hold the port: the web client still works.
					mcpProblem = `MCP endpoint off: cannot listen on ${mcpHost}:${mcpPort} (${errorMessage(error)}). Pass --mcp-port to use another port.`;
				}
			}
			server.setMcp({ store: mcpStore, url: mcpUrl });
			const shownHost =
				host === "0.0.0.0" || host === "::" ? "localhost" : host.includes(":") ? `[${host}]` : host;
			const url = `${tls ? "https" : "http"}://${shownHost}:${address.port}/`;
			const signIn = configured ? url : `${url}#token=${token}`;
			if (context.json) {
				context.output.jsonLine({
					type: "listening",
					url,
					host,
					port: address.port,
					tls: Boolean(tls),
					appEncryption,
					profileEncrypted: profile === "encrypted",
					unlock: unlockMode,
					...(mcpUrl ? { mcp: { url: mcpUrl, connections: mcpStore.list().length } } : {}),
				});
			} else {
				context.output.writeErrLine(`WingsuitEagle (LINE web client): ${signIn}`);
				if (configured) context.output.writeErrLine(`Sign in with the token from ${TOKEN_ENV}.`);
				context.output.writeErrLine(
					`Transport: ${tls ? "HTTPS" : "plain HTTP"} · in-page encryption: ${appEncryption ? "on" : "off"} · profile: ${profile}.`,
				);
				if (unlockMode === "browser") {
					context.output.writeErrLine(
						"The profile is locked. Every browser sign-in asks for its passphrase; the first one also connects to LINE.",
					);
				}
				if (!tls && !isLoopback(host)) {
					context.output.writeErrLine(
						appEncryption
							? "Warning: plain HTTP on a network address. Browsers on other devices refuse in-page encryption without HTTPS, so they cannot sign in; add --tls-cert/--tls-key."
							: "Warning: plain HTTP on a network address. The token and your messages cross the network unencrypted; add --tls-cert/--tls-key.",
					);
				}
				if (mcpUrl) {
					context.output.writeErrLine(
						`MCP endpoint (Codex, Claude Code): ${mcpUrl}/<token> · make connections in the web client: Settings → MCP.`,
					);
					if (fixedMcp) {
						context.output.writeErrLine(
							`--mcp connection: scopes ${[...fixedMcp.scopes].join(",")} · chats: ${fixedMcp.chats ? fixedMcp.chats.join(", ") : "all"} · tools: ${mcpToolNames(fixedMcp.scopes).join(", ")}`,
						);
						context.output.writeErrLine(
							context.getString("mcp-token") || context.settings.env[MCP_TOKEN_ENV]
								? `Its clients send the token from ${MCP_TOKEN_ENV} as a Bearer token.`
								: `Its token (Bearer): ${fixedMcp.token}`,
						);
					}
					if (!isLoopback(mcpHost)) {
						context.output.writeErrLine(
							"Warning: the MCP endpoint is plain HTTP on a network address. Only publish it to this machine (Docker: -p 127.0.0.1:8788:8788).",
						);
					}
				}
				if (mcpProblem) context.output.writeErrLine(mcpProblem);
				context.output.writeErrLine("Press Ctrl+C to stop.");
			}

			// `docker stop` sends SIGTERM; treat it like Ctrl+C.
			let onTerm = () => {};
			const stopped = new Promise<void>((resolve) => {
				onTerm = () => resolve();
				if (context.signal.aborted) resolve();
				context.signal.addEventListener("abort", onTerm, { once: true });
				process.once("SIGTERM", onTerm);
			});
			await stopped;
			process.off("SIGTERM", onTerm);
			context.output.writeErrLine("Stopping…");
			await endpoint?.close();
			await server.close();
			await mcpStore.flush().catch(() => {});
			return { ok: true };
		};

		const createServer = (source: Pick<WebServerOptions, "service" | "unlock">): WebServer => {
			try {
				return new WebServer({
					...source,
					token,
					historySize,
					assets,
					appEncryption,
					...(tls ? { tls } : {}),
					version: VERSION,
				});
			} catch (error) {
				throw new CliError(
					"USAGE",
					`Cannot use the TLS certificate or key: ${errorMessage(error)}`,
				);
			}
		};

		if (unlockMode !== "browser") {
			return await withClient(context, async (session) => {
				const service = await loadService(session);
				return await serveUntilStopped(
					createServer({ service }),
					session.store.encrypted ? "encrypted" : "plain JSON",
				);
			});
		}

		// Browser unlock: nothing secret is read at startup. The first correct
		// passphrase opens the profile and connects to LINE; later sign-ins are
		// checked against the unlocked key. Attempts run one at a time.
		if (
			context.settings.passphraseFile ||
			context.settings.env[PASSPHRASE_FILE_ENV] ||
			context.settings.env[PASSPHRASE_ENV]
		) {
			context.output.writeErrLine(
				`Note: --passphrase-file, ${PASSPHRASE_FILE_ENV} and ${PASSPHRASE_ENV} are ignored; the passphrase is asked in the browser. Remove them (and the file).`,
			);
		}
		let connected: { session: ConnectedSession; service: ChatService } | undefined;
		let queue: Promise<unknown> = Promise.resolve();
		const unlock = (passphrase: string): Promise<ChatService> => {
			const attempt = queue.then(async () => {
				if (connected) {
					if (!(await connected.session.store.checkPassphrase(passphrase))) {
						throw new CliError("PROFILE_LOCKED", "Wrong passphrase");
					}
					return connected.service;
				}
				const session = await connect(context, { passphrase });
				try {
					connected = { session, service: await loadService(session) };
				} catch (error) {
					await session.store.flush().catch(() => {});
					throw error;
				}
				context.output.writeErrLine("Profile unlocked from the browser; connected to LINE.");
				return connected.service;
			});
			queue = attempt.catch(() => {});
			return attempt;
		};
		try {
			return await serveUntilStopped(createServer({ unlock }), "encrypted");
		} finally {
			await connected?.session.store.flush();
		}
	},
};

export const serveCommands: CommandSpec[] = [serveCommand];
