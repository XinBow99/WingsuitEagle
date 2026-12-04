import { readFile } from "node:fs/promises";
import type { CommandSpec } from "../command.ts";
import { CliError, errorMessage, UsageError } from "../errors.ts";
import { generateToken, loadWebAssets, WebServer } from "../server/web-server.ts";
import { withClient } from "../session.ts";
import { ChatService } from "../tui/service.ts";
import { VERSION } from "../version.ts";

const TOKEN_ENV = "LINEJS_WEB_TOKEN";
const CERT_ENV = "LINEJS_WEB_TLS_CERT";
const KEY_ENV = "LINEJS_WEB_TLS_KEY";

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
	],
	examples: [
		"line serve",
		"line serve --port 9000 --square",
		"line serve --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem",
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

		return await withClient(context, async (session) => {
			const service = new ChatService(session, {
				square: context.getBool("square", false),
				e2ee: context.getBool("e2ee", true),
				cwd: context.settings.cwd,
			});
			const warnings = await service.load();
			for (const warning of warnings) context.output.writeErrLine(warning);

			let server: WebServer;
			try {
				server = new WebServer({
					service,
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
			const address = await server.listen(port, host);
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
					profileEncrypted: session.store.encrypted,
				});
			} else {
				context.output.writeErrLine(`WingsuitEagle (LINE web client): ${signIn}`);
				if (configured) context.output.writeErrLine(`Sign in with the token from ${TOKEN_ENV}.`);
				context.output.writeErrLine(
					`Transport: ${tls ? "HTTPS" : "plain HTTP"} · in-page encryption: ${appEncryption ? "on" : "off"} · profile: ${session.store.encrypted ? "encrypted" : "plain JSON"}.`,
				);
				if (!tls && !isLoopback(host)) {
					context.output.writeErrLine(
						appEncryption
							? "Warning: plain HTTP on a network address. Browsers on other devices refuse in-page encryption without HTTPS, so they cannot sign in; add --tls-cert/--tls-key."
							: "Warning: plain HTTP on a network address. The token and your messages cross the network unencrypted; add --tls-cert/--tls-key.",
					);
				}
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
			await server.close();
			return { ok: true };
		});
	},
};

export const serveCommands: CommandSpec[] = [serveCommand];
