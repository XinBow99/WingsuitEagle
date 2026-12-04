import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { isIP, type AddressInfo } from "node:net";
import type { MessageReactionType } from "@evex-dev/linejs-types";
import { CliError, errorMessage } from "../errors.ts";
import { McpConnectionError, type McpConnectionStore } from "./mcp-connections.ts";
import { extensionForMime } from "../files.ts";
import type { Conversation } from "../tui/conversations.ts";
import { MEDIA_CONTENT_TYPES } from "../tui/format.ts";
import type { ChatEntry, ChatService } from "../tui/service.ts";
import {
	AAD,
	ChannelError,
	decodeFrame,
	deriveServerKey,
	encodeFrame,
	open,
	ReplayGuard,
	seal,
} from "./secure-channel.ts";

/** A chat as the web frontend sees it. */
export interface ConversationDto {
	mid: string;
	name: string;
	kind: Conversation["kind"];
	unread: number;
	lastActivity: number;
	lastText?: string;
}

/** A message as the web frontend sees it: display data only, no LINE handles. */
export interface MessageDto {
	ref: number;
	chatMid: string;
	id?: string;
	at: number;
	senderMid: string;
	sender: string;
	body: string;
	contentType: string;
	mine: boolean;
	edited: boolean;
	/** `GET /api/messages/:ref/media` returns the content. */
	media: boolean;
	/** Sticker messages: `GET /api/stickers/:id` returns the image. */
	sticker?: { id: string; animated: boolean };
	/**
	 * Replies: the message replied to. `ref`, `sender` and `body` are only
	 * there while the backend still holds that message.
	 */
	replyTo?: { id: string; ref?: number; senderMid?: string; sender?: string; body?: string };
}

const QUOTE_LIMIT = 140;

/** A message as it arrives from LINE, for listeners other than the browsers. */
export interface LiveMessage {
	message: MessageDto;
	conversation: ConversationDto;
	edited: boolean;
}

export interface WebAsset {
	type: string;
	body: Buffer;
	/** Strong validator, so a reload revalidates with a 304 instead of refetching. */
	etag?: string;
}

export interface WebServerOptions {
	/** The LINE session to serve. Leave it out together with `unlock`. */
	service?: ChatService;
	/**
	 * Unlock the encrypted profile in the browser. Every browser session must
	 * send the profile passphrase (inside the encrypted channel) before it may
	 * use the API. The first correct one opens the LINE session: this returns
	 * the service then, and checks the passphrase again on later calls. It
	 * throws a PROFILE_LOCKED CliError for a wrong passphrase. Needs app
	 * encryption, and turns the plain Bearer API off.
	 */
	unlock?: (passphrase: string) => Promise<ChatService>;
	/** Shared secret the browser proves it knows to start a session. */
	token: string;
	/** Messages loaded when a chat is first opened. */
	historySize: number;
	/** Frontend files by URL path (`/`, `/app.js`, ...). */
	assets: ReadonlyMap<string, WebAsset>;
	/** Serve HTTPS with this certificate chain and private key (PEM). */
	tls?: { cert: string | Buffer; key: string | Buffer };
	/**
	 * Encrypt every API call and event in the browser as well (default true).
	 * Browser sessions then only work through the encrypted channel; the plain
	 * JSON API stays available to `Authorization: Bearer` clients over HTTPS.
	 */
	appEncryption?: boolean;
	/** Largest accepted upload in bytes (default 50 MiB). */
	maxUploadBytes?: number;
	/** Interval between SSE keep-alive comments (default 25 s). */
	heartbeatMs?: number;
	/** Fetch used for sticker images (tests replace it). */
	fetch?: typeof fetch;
	version: string;
	/**
	 * MCP connections the settings page manages, and the URL clients reach the
	 * endpoint at (undefined when the endpoint is not running).
	 */
	mcp?: { store: McpConnectionStore; url: string | undefined };
}

/** LINE's public sticker CDN (the same URLs `TalkMessage.getStickerURL()` builds). */
export function stickerUrl(id: string, animated: boolean): string {
	const file = animated ? "sticker_animation.png" : "sticker.png";
	return `https://stickershop.line-scdn.net/stickershop/v1/sticker/${id}/android/${file}`;
}

const STICKER_CACHE_SIZE = 300;
const STICKER_BYTES_LIMIT = 2 * 1024 * 1024;

export const REACTIONS: readonly MessageReactionType[] = [
	"NICE",
	"LOVE",
	"FUN",
	"AMAZING",
	"SAD",
	"OMG",
] as MessageReactionType[];

const JSON_LIMIT = 64 * 1024;
const TEXT_LIMIT = 10_000;
const MAX_SESSIONS = 64;
const MAX_PENDING_HANDSHAKES = 32;
const HANDSHAKE_TTL_MS = 60_000;
/** Wrong profile passphrases allowed per window, across all sessions. */
const UNLOCK_FAILURES = 5;
const UNLOCK_WINDOW_MS = 5 * 60_000;
const PASSPHRASE_LIMIT = 1024;
const MID_PATTERN = /^[a-z][0-9A-Za-z_-]{1,80}$/;
/** Media types a browser may render inline; anything else is a download. */
const INLINE_MEDIA = new Set([
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
	"video/mp4",
	"video/webm",
	"video/quicktime",
	"audio/mpeg",
	"audio/mp4",
	"audio/aac",
	"audio/ogg",
	"audio/wav",
	"audio/webm",
	"audio/x-m4a",
]);
const FRONTEND_FILES: Record<string, string> = {
	"/": "index.html",
	"/app.js": "app.js",
	"/secure.js": "secure.js",
	"/markdown.js": "markdown.js",
	"/app.css": "app.css",
	"/icon.svg": "icon.svg",
};
const CONTENT_TYPES: Record<string, string> = {
	html: "text/html; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	css: "text/css; charset=utf-8",
	svg: "image/svg+xml",
	woff2: "font/woff2",
};
const PAGE_CSP = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"font-src 'self'",
	"img-src 'self' blob:",
	"media-src 'self' blob:",
	"connect-src 'self'",
	"form-action 'self'",
	"base-uri 'none'",
	"frame-ancestors 'none'",
	"object-src 'none'",
	"require-trusted-types-for 'script'",
	"trusted-types 'none'",
].join("; ");
/** Headers an encrypted request may carry into the API. */
const INNER_HEADERS = new Set(["content-type", "x-filename"]);

class HttpError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

/** A request as the API routes see it, whichever transport carried it. */
interface ApiRequest {
	method: string;
	url: URL;
	header(name: string): string | undefined;
	body(limit: number): Promise<Buffer>;
}

/** What a route answers; the transport turns it into bytes on the wire. */
interface ApiResult {
	status: number;
	json?: unknown;
	bytes?: Buffer;
	headers?: Record<string, string>;
}

interface Session {
	id: string;
	/** Present for browser sessions made through the encrypted handshake. */
	key?: Buffer;
	/** False until this session sent the profile passphrase (unlock mode only). */
	unlocked: boolean;
	replay: ReplayGuard;
	lastUsed: number;
}

interface Stream {
	res: ServerResponse;
	session?: Session;
	/** Event counter for encrypted streams: the browser rejects repeats. */
	sent: number;
}

export function conversationDto(conversation: Conversation): ConversationDto {
	return {
		mid: conversation.mid,
		name: conversation.name,
		kind: conversation.kind,
		unread: conversation.unread,
		lastActivity: conversation.lastActivity,
		...(conversation.lastText === undefined ? {} : { lastText: conversation.lastText }),
	};
}

export function messageDto(
	entry: ChatEntry,
	lookup: (id: string) => ChatEntry | undefined = () => undefined,
): MessageDto {
	const original = entry.replyToId ? lookup(entry.replyToId) : undefined;
	return {
		ref: entry.ref,
		chatMid: entry.chatMid,
		...(entry.id === undefined ? {} : { id: entry.id }),
		at: entry.at,
		senderMid: entry.senderMid,
		sender: entry.sender,
		body: entry.body,
		contentType: entry.contentType,
		mine: entry.mine,
		edited: entry.edited,
		media: MEDIA_CONTENT_TYPES.has(entry.contentType),
		...(entry.sticker
			? { sticker: { id: entry.sticker.id, animated: entry.sticker.animated } }
			: {}),
		...(entry.replyToId
			? {
					replyTo: {
						id: entry.replyToId,
						...(original
							? {
									ref: original.ref,
									senderMid: original.senderMid,
									sender: original.sender,
									body:
										original.body.length > QUOTE_LIMIT
											? `${original.body.slice(0, QUOTE_LIMIT)}…`
											: original.body,
								}
							: {}),
					},
				}
			: {}),
	};
}

/** Random token for `line serve` when none is configured. */
export function generateToken(): string {
	return randomBytes(24).toString("base64url");
}

/**
 * Load the frontend files. They live in `packages/cli/web`, which is
 * `../web` from the bundled `dist/line.mjs` and `../../web` from this source file.
 */
export async function loadWebAssets(directory?: URL): Promise<Map<string, WebAsset>> {
	const candidates = directory
		? [directory]
		: [new URL("../web/", import.meta.url), new URL("../../web/", import.meta.url)];
	for (const base of candidates) {
		const assets = new Map<string, WebAsset>();
		try {
			for (const [path, file] of Object.entries(FRONTEND_FILES)) {
				addAsset(assets, path, file, await readFile(new URL(file, base)));
			}
		} catch {
			continue; // Try the next location.
		}
		await loadVendorAssets(assets);
		return assets;
	}
	throw new CliError("NOT_FOUND", "The web frontend files were not found next to the CLI.");
}

/** @param file decides the content type by its extension */
function addAsset(assets: Map<string, WebAsset>, path: string, file: string, body: Buffer): void {
	const extension = file.split(".").at(-1)!;
	assets.set(path, {
		type: CONTENT_TYPES[extension] ?? "application/octet-stream",
		body,
		etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`,
	});
}

/**
 * Libraries the page loads on demand, served from the CLI's own dependencies:
 * KaTeX for $math$ and highlight.js for code blocks. They are optional; when
 * one is missing, math and code are shown as plain text.
 */
async function loadVendorAssets(assets: Map<string, WebAsset>): Promise<void> {
	const require = createRequire(import.meta.url);
	const add = async (path: string, file: string) =>
		addAsset(assets, path, file, await readFile(file));
	try {
		const dist = join(dirname(require.resolve("katex/package.json")), "dist");
		await add("/vendor/katex/katex.mjs", join(dist, "katex.mjs"));
		await add("/vendor/katex/katex.min.css", join(dist, "katex.min.css"));
		// The stylesheet lists woff2 first, which every supported browser reads.
		for (const font of await readdir(join(dist, "fonts"))) {
			if (font.endsWith(".woff2"))
				await add(`/vendor/katex/fonts/${font}`, join(dist, "fonts", font));
		}
	} catch {
		// Without KaTeX, math stays as its TeX source.
	}
	try {
		const root = dirname(require.resolve("@highlightjs/cdn-assets/package.json"));
		await add("/vendor/highlight.min.js", join(root, "es", "highlight.min.js"));
	} catch {
		// Without highlight.js, code blocks are not coloured.
	}
}

function digest(value: string): Buffer {
	return createHash("sha256").update(value).digest();
}

function safeEqual(a: string, b: string): boolean {
	return timingSafeEqual(digest(a), digest(b));
}

function parseCookies(header: string | undefined): Map<string, string> {
	const cookies = new Map<string, string>();
	for (const part of header?.split(";") ?? []) {
		const index = part.indexOf("=");
		if (index > 0) cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
	}
	return cookies;
}

function cleanFilename(raw: string | undefined): string {
	let name = "file";
	if (raw) {
		try {
			name = decodeURIComponent(raw);
		} catch {
			name = raw;
		}
	}
	// oxlint-disable-next-line no-control-regex -- strip control characters from a client filename
	const controls = /[\u0000-\u001f\u007f]/g;
	name = name
		.replace(controls, "")
		.replace(/^.*[\\/]/, "")
		.trim();
	return name.slice(0, 200) || "file";
}

function statusOf(error: unknown): number {
	if (error instanceof HttpError) return error.status;
	if (error instanceof ChannelError) return 400;
	if (error instanceof CliError) {
		if (error.code === "NOT_FOUND") return 404;
		if (error.code === "USAGE") return 400;
	}
	return 502;
}

/** HSTS is only safe for real host names: on localhost it would pin every port. */
function hstsHost(hostHeader: string | undefined): boolean {
	const host = (hostHeader ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
	return Boolean(host) && !isIP(host) && host !== "localhost" && !host.endsWith(".localhost");
}

/**
 * The backend of the web client: it owns the LINE session (through
 * `ChatService`) and exposes it as a small JSON API plus a Server-Sent Events
 * stream. The browser frontend only renders what this returns.
 */
export class WebServer {
	readonly #options: WebServerOptions;
	#service: ChatService | undefined;
	readonly #server: Server;
	readonly #tls: boolean;
	readonly #appEncryption: boolean;
	readonly #cookie: string;
	readonly #sessions = new Map<string, Session>();
	readonly #handshakes = new Map<string, { key: Buffer; expires: number }>();
	readonly #streams = new Set<Stream>();
	readonly #loaded = new Set<string>();
	readonly #loading = new Map<string, Promise<void>>();
	/** Sticker images by URL, oldest first (a small LRU: stickers repeat a lot). */
	readonly #stickers = new Map<string, Promise<Buffer | undefined>>();
	#failedLogins: number[] = [];
	#failedUnlocks: number[] = [];
	#heartbeat?: NodeJS.Timeout;
	#stopListening?: () => Promise<void>;
	readonly #messageListeners = new Set<(message: LiveMessage) => void>();
	#mcp: WebServerOptions["mcp"];

	constructor(options: WebServerOptions) {
		this.#options = options;
		this.#service = options.service;
		this.#mcp = options.mcp;
		this.#tls = Boolean(options.tls);
		this.#appEncryption = options.appEncryption ?? true;
		if (!options.service && !options.unlock) {
			throw new Error("WebServer needs a service or an unlock callback.");
		}
		if (options.unlock && !this.#appEncryption) {
			throw new Error("Unlocking the profile in the browser needs app encryption.");
		}
		// `__Host-` cookies must be Secure, host-only and Path=/; browsers enforce it.
		this.#cookie = this.#tls ? "__Host-linejs_session" : "linejs_session";
		const handler = (req: IncomingMessage, res: ServerResponse) => {
			void this.#handle(req, res);
		};
		this.#server = options.tls
			? createTlsServer(
					{ cert: options.tls.cert, key: options.tls.key, minVersion: "TLSv1.2" },
					handler,
				)
			: createServer(handler);
	}

	get secure(): boolean {
		return this.#tls;
	}

	get appEncryption(): boolean {
		return this.#appEncryption;
	}

	/** Let the settings page manage MCP connections, once the endpoint's URL is known. */
	setMcp(mcp: WebServerOptions["mcp"]): void {
		this.#mcp = mcp;
	}

	/** True until a browser has unlocked the profile (unlock mode only). */
	get locked(): boolean {
		return !this.#service;
	}

	/** The LINE session; routes only run for unlocked sessions, so it exists then. */
	get #svc(): ChatService {
		if (!this.#service) throw new HttpError(423, "Enter the profile passphrase.");
		return this.#service;
	}

	get #maxUpload(): number {
		return this.#options.maxUploadBytes ?? 50 * 1024 * 1024;
	}

	/** Start listening to LINE and serving HTTP(S). Resolves with the bound address. */
	async listen(port: number, host: string): Promise<AddressInfo> {
		if (this.#service) this.#attach(this.#service);
		this.#heartbeat = setInterval(() => {
			for (const stream of this.#streams) stream.res.write(": ping\n\n");
		}, this.#options.heartbeatMs ?? 25_000);
		this.#heartbeat.unref?.();
		await new Promise<void>((resolve, reject) => {
			this.#server.once("error", reject);
			this.#server.listen(port, host, () => {
				this.#server.off("error", reject);
				resolve();
			});
		});
		return this.#server.address() as AddressInfo;
	}

	/** Start relaying LINE events from `service` to the browsers. */
	#attach(service: ChatService): void {
		this.#stopListening = service.start({
			onMessage: (incoming) => {
				const live: LiveMessage = {
					message: this.#dto(incoming.entry),
					conversation: conversationDto(incoming.conversation),
					edited: incoming.edited,
				};
				this.#broadcast("message", live);
				for (const listener of this.#messageListeners) {
					try {
						listener(live);
					} catch {
						// A listener's failure must not stop the browsers' stream.
					}
				}
			},
			onCall: () => this.#broadcast("call", {}),
			onError: (error) => this.#broadcast("notice", { level: "error", text: errorMessage(error) }),
		});
	}

	async close(): Promise<void> {
		if (this.#heartbeat) clearInterval(this.#heartbeat);
		for (const stream of this.#streams) stream.res.end();
		this.#streams.clear();
		await new Promise<void>((resolve) => {
			this.#server.close(() => resolve());
			this.#server.closeAllConnections();
		});
		await this.#stopListening?.();
	}

	// ------------------------------------------------------------ plumbing

	#dto(entry: ChatEntry): MessageDto {
		return messageDto(entry, (id) => this.#svc.entryById(id));
	}

	#broadcast(type: string, data: unknown): void {
		const plain = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const stream of this.#streams) {
			const key = stream.session?.key;
			if (!key) {
				stream.res.write(plain);
				continue;
			}
			stream.sent += 1;
			const sealed = seal(
				key,
				Buffer.from(JSON.stringify({ n: stream.sent, type, data })),
				AAD.event,
			);
			stream.res.write(`event: secure\ndata: ${sealed.toString("base64")}\n\n`);
		}
	}

	#baseHeaders(req: IncomingMessage, res: ServerResponse): void {
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader("X-Frame-Options", "DENY");
		res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
		res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
		res.setHeader("Permissions-Policy", "camera=(), geolocation=(), microphone=()");
		res.setHeader("Vary", "Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Cookie");
		if (this.#tls && hstsHost(req.headers.host)) {
			// One day to start with; raise it once HTTPS is known to stay.
			res.setHeader("Strict-Transport-Security", "max-age=86400");
		}
	}

	#write(res: ServerResponse, result: ApiResult): void {
		res.statusCode = result.status;
		for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
		if (result.bytes) {
			res.setHeader("Content-Length", result.bytes.length);
			res.end(result.bytes);
			return;
		}
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
		if (result.json === undefined) {
			res.end();
			return;
		}
		res.setHeader("Content-Type", "application/json; charset=utf-8");
		res.end(JSON.stringify(result.json));
	}

	/**
	 * Fetch Metadata resource isolation: browsers label every request, and only
	 * same-origin requests (or direct navigations to the page) are allowed.
	 * `same-site` is refused on purpose: every localhost port is the same site.
	 */
	#allowedByFetchMetadata(req: IncomingMessage, path: string): boolean {
		const site = req.headers["sec-fetch-site"];
		if (!site || site === "same-origin" || site === "none") return true;
		const mode = req.headers["sec-fetch-mode"];
		const dest = req.headers["sec-fetch-dest"];
		return (
			mode === "navigate" &&
			req.method === "GET" &&
			!path.startsWith("/api/") &&
			dest !== "object" &&
			dest !== "embed"
		);
	}

	/** State-changing requests from a browser must come from this origin. */
	#allowedOrigin(req: IncomingMessage): boolean {
		if (req.method === "GET" || req.method === "HEAD") return true;
		const origin = req.headers.origin;
		if (!origin) return true;
		const host = req.headers.host;
		return origin === `${this.#tls ? "https" : "http"}://${host}`;
	}

	#bearer(req: IncomingMessage): boolean {
		const auth = req.headers.authorization;
		return Boolean(
			auth?.startsWith("Bearer ") && safeEqual(auth.slice(7).trim(), this.#options.token),
		);
	}

	#session(req: IncomingMessage): Session | undefined {
		const id = parseCookies(req.headers.cookie).get(this.#cookie);
		const session = id ? this.#sessions.get(id) : undefined;
		if (session) session.lastUsed = Date.now();
		return session;
	}

	#createSession(key?: Buffer): Session {
		const session: Session = {
			id: randomBytes(32).toString("base64url"),
			...(key ? { key } : {}),
			unlocked: !this.#options.unlock,
			replay: new ReplayGuard(),
			lastUsed: Date.now(),
		};
		this.#sessions.set(session.id, session);
		while (this.#sessions.size > MAX_SESSIONS) {
			let oldest: Session | undefined;
			for (const candidate of this.#sessions.values()) {
				if (!oldest || candidate.lastUsed < oldest.lastUsed) oldest = candidate;
			}
			if (!oldest) break;
			this.#sessions.delete(oldest.id);
		}
		return session;
	}

	#sessionCookie(session: Session): string {
		return `${this.#cookie}=${session.id}; HttpOnly; SameSite=Strict; Path=/${this.#tls ? "; Secure" : ""}`;
	}

	#throttle(): void {
		const now = Date.now();
		this.#failedLogins = this.#failedLogins.filter((at) => now - at < 60_000);
		if (this.#failedLogins.length >= 10) {
			throw new HttpError(429, "Too many failed sign-ins; wait a minute.");
		}
	}

	#failed(): void {
		this.#failedLogins.push(Date.now());
	}

	async #readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
		const declared = Number(req.headers["content-length"] ?? 0);
		if (declared > limit) throw new HttpError(413, "Request body is too large.");
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req) {
			size += (chunk as Buffer).length;
			if (size > limit) throw new HttpError(413, "Request body is too large.");
			chunks.push(chunk as Buffer);
		}
		return Buffer.concat(chunks);
	}

	async #readJson(request: ApiRequest): Promise<Record<string, unknown>> {
		// Requiring JSON also forces a CORS preflight for any cross-origin caller.
		if (!request.header("content-type")?.startsWith("application/json")) {
			throw new HttpError(415, "Expected application/json.");
		}
		const body = await request.body(JSON_LIMIT);
		try {
			const value: unknown = JSON.parse(body.toString("utf8") || "{}");
			if (value && typeof value === "object" && !Array.isArray(value)) {
				return value as Record<string, unknown>;
			}
		} catch {
			// Fall through.
		}
		throw new HttpError(400, "Expected a JSON object.");
	}

	#plainRequest(req: IncomingMessage, url: URL): ApiRequest {
		return {
			method: req.method ?? "GET",
			url,
			header: (name) => {
				const value = req.headers[name.toLowerCase()];
				return Array.isArray(value) ? value[0] : value;
			},
			body: (limit) => this.#readBody(req, limit),
		};
	}

	#entry(rawRef: string): ChatEntry {
		const ref = Number(rawRef);
		const entry = Number.isInteger(ref) ? this.#svc.entry(ref) : undefined;
		if (!entry) throw new HttpError(404, `Message #${rawRef} is no longer available.`);
		return entry;
	}

	#chatMid(raw: string): string {
		let mid: string;
		try {
			mid = decodeURIComponent(raw);
		} catch {
			throw new HttpError(400, "Invalid chat id.");
		}
		if (!MID_PATTERN.test(mid)) throw new HttpError(400, "Invalid chat id.");
		return mid;
	}

	// ------------------------------------------------------------ routing

	async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		this.#baseHeaders(req, res);
		const url = new URL(req.url ?? "/", "http://localhost");
		const path = url.pathname;
		try {
			if (!this.#allowedByFetchMetadata(req, path) || !this.#allowedOrigin(req)) {
				throw new HttpError(403, "Cross-site requests are not allowed.");
			}
			if (!path.startsWith("/api/")) {
				this.#serveAsset(req, res, path);
				return;
			}
			if (path === "/api/config" && req.method === "GET") {
				this.#write(res, {
					status: 200,
					json: {
						encryption: this.#appEncryption ? "app" : "none",
						tls: this.#tls,
						unlock: this.#options.unlock ? "browser" : "none",
					},
				});
				return;
			}
			if (path.startsWith("/api/session")) {
				this.#write(res, await this.#sessionRoute(req, url));
				return;
			}
			if (path === "/api/rpc") {
				await this.#rpc(req, res);
				return;
			}
			const session = this.#session(req);
			if (path === "/api/events" && req.method === "GET") {
				if (!session?.unlocked && !this.#plainAllowed(req)) {
					throw new HttpError(401, "Sign in first.");
				}
				this.#openStream(req, res, session?.key ? session : undefined);
				return;
			}
			if (!this.#plainAllowed(req, session)) {
				throw new HttpError(
					session ? 403 : 401,
					session ? "This server only answers encrypted requests." : "Sign in first.",
				);
			}
			this.#write(res, await this.#route(this.#plainRequest(req, url)));
		} catch (error) {
			if (res.headersSent) {
				res.destroy();
				return;
			}
			this.#write(res, {
				status: statusOf(error),
				json: { error: { message: errorMessage(error) } },
			});
		}
	}

	/**
	 * Who may use the plain JSON API. Without app encryption: any signed-in
	 * session or Bearer client. With it: only Bearer clients, and only over
	 * HTTPS, so the token never travels in clear text.
	 */
	#plainAllowed(req: IncomingMessage, session = this.#session(req)): boolean {
		// Unlock mode: only browsers that sent the passphrase get in.
		if (this.#options.unlock) return false;
		if (!this.#appEncryption) return Boolean(session) || this.#bearer(req);
		return this.#tls && this.#bearer(req);
	}

	#serveAsset(req: IncomingMessage, res: ServerResponse, path: string): void {
		const asset = this.#options.assets.get(path);
		if (!asset || (req.method !== "GET" && req.method !== "HEAD")) {
			throw new HttpError(404, "Not found.");
		}
		res.setHeader("Content-Type", asset.type);
		res.setHeader("Cache-Control", "no-cache");
		if (asset.etag) res.setHeader("ETag", asset.etag);
		if (asset.type.startsWith("text/html")) res.setHeader("Content-Security-Policy", PAGE_CSP);
		if (asset.etag && req.headers["if-none-match"] === asset.etag) {
			res.statusCode = 304;
			res.end();
			return;
		}
		res.statusCode = 200;
		res.end(req.method === "HEAD" ? undefined : asset.body);
	}

	async #sessionRoute(req: IncomingMessage, url: URL): Promise<ApiResult> {
		const request = this.#plainRequest(req, url);
		const method = req.method ?? "GET";
		const path = url.pathname;

		if (path === "/api/session" && method === "GET") {
			const session = this.#session(req);
			return { status: session?.unlocked || this.#plainAllowed(req, session) ? 204 : 401 };
		}
		if (path === "/api/session" && method === "DELETE") {
			const id = parseCookies(req.headers.cookie).get(this.#cookie);
			if (id) this.#sessions.delete(id);
			return {
				status: 204,
				headers: {
					"Set-Cookie": `${this.#cookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${this.#tls ? "; Secure" : ""}`,
					"Clear-Site-Data": '"cookies", "storage"',
				},
			};
		}
		if (path === "/api/session" && method === "POST") {
			// Sending the token itself is only allowed when there is no app encryption.
			if (this.#appEncryption) {
				throw new HttpError(400, "This server signs in with the encrypted handshake.");
			}
			this.#throttle();
			const body = await this.#readJson(request);
			if (typeof body.token !== "string" || !safeEqual(body.token, this.#options.token)) {
				this.#failed();
				throw new HttpError(401, "Wrong token.");
			}
			const session = this.#createSession();
			return { status: 204, headers: { "Set-Cookie": this.#sessionCookie(session) } };
		}
		if (path === "/api/session/handshake" && method === "POST") {
			if (!this.#appEncryption) throw new HttpError(404, "App encryption is off.");
			this.#throttle();
			const body = await this.#readJson(request);
			const clientKey =
				typeof body.clientKey === "string" ? Buffer.from(body.clientKey, "base64") : undefined;
			if (!clientKey) throw new HttpError(400, "Missing clientKey.");
			const { serverKey, key } = deriveServerKey(clientKey, this.#options.token);
			const now = Date.now();
			for (const [id, pending] of this.#handshakes) {
				if (pending.expires < now) this.#handshakes.delete(id);
			}
			if (this.#handshakes.size >= MAX_PENDING_HANDSHAKES) {
				throw new HttpError(429, "Too many sign-ins in progress.");
			}
			const handshakeId = randomUUID();
			this.#handshakes.set(handshakeId, { key, expires: now + HANDSHAKE_TTL_MS });
			return { status: 200, json: { handshakeId, serverKey: serverKey.toString("base64") } };
		}
		if (path === "/api/session/confirm" && method === "POST") {
			if (!this.#appEncryption) throw new HttpError(404, "App encryption is off.");
			this.#throttle();
			const body = await this.#readJson(request);
			const handshakeId = typeof body.handshakeId === "string" ? body.handshakeId : "";
			const pending = this.#handshakes.get(handshakeId);
			this.#handshakes.delete(handshakeId);
			if (!pending || pending.expires < Date.now()) {
				throw new HttpError(400, "The sign-in expired; try again.");
			}
			try {
				open(
					pending.key,
					Buffer.from(String(body.proof ?? ""), "base64"),
					AAD.confirmClient(handshakeId),
				);
			} catch {
				// The browser derived another key: it does not know the token.
				this.#failed();
				throw new HttpError(401, "Wrong token.");
			}
			const session = this.#createSession(pending.key);
			const proof = seal(pending.key, Buffer.from("server"), AAD.confirmServer(handshakeId));
			return {
				status: 200,
				json: { proof: proof.toString("base64") },
				headers: { "Set-Cookie": this.#sessionCookie(session) },
			};
		}
		throw new HttpError(404, "Not found.");
	}

	/**
	 * The encrypted transport: one POST carries a sealed API request (method,
	 * path, headers and body) and gets a sealed response back. Observers on the
	 * network, or a proxy that terminates TLS, see neither the content nor
	 * which API was called.
	 */
	async #rpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.method !== "POST") throw new HttpError(405, "Method not allowed.");
		const session = this.#session(req);
		if (!session?.key) throw new HttpError(401, "Sign in first.");
		const sealed = await this.#readBody(req, this.#maxUpload + JSON_LIMIT);
		let plain: Buffer;
		try {
			plain = open(session.key, sealed, AAD.request);
		} catch {
			// Most likely a page holding the key of an older session.
			throw new HttpError(401, "The encrypted session does not match; sign in again.");
		}
		const { header, body } = decodeFrame(plain);
		const seq = Number(header.seq);
		if (!session.replay.accept(seq)) throw new HttpError(409, "Replayed or stale request.");

		const method = String(header.method ?? "GET").toUpperCase();
		const path = String(header.path ?? "");
		const url = new URL(path, "http://localhost");
		const headers = new Map<string, string>();
		if (header.headers && typeof header.headers === "object") {
			for (const [name, value] of Object.entries(header.headers as Record<string, unknown>)) {
				if (INNER_HEADERS.has(name.toLowerCase()) && typeof value === "string") {
					headers.set(name.toLowerCase(), value);
				}
			}
		}
		let result: ApiResult;
		if (
			!path.startsWith("/api/") ||
			url.pathname === "/api/rpc" ||
			url.pathname === "/api/events" ||
			url.pathname.startsWith("/api/session")
		) {
			result = { status: 404, json: { error: { message: "Not found." } } };
		} else {
			const inner: ApiRequest = {
				method,
				url,
				header: (name) => headers.get(name.toLowerCase()),
				body: async (limit) => {
					if (body.length > limit) throw new HttpError(413, "Request body is too large.");
					return body;
				},
			};
			try {
				if (url.pathname === "/api/unlock") result = await this.#unlock(session, inner);
				else if (!session.unlocked) throw new HttpError(423, "Enter the profile passphrase.");
				else result = await this.#route(inner);
			} catch (error) {
				result = { status: statusOf(error), json: { error: { message: errorMessage(error) } } };
			}
		}

		const innerHeaders: Record<string, string> = { ...result.headers };
		let payload = result.bytes;
		if (!payload && result.json !== undefined) {
			payload = Buffer.from(JSON.stringify(result.json));
			innerHeaders["Content-Type"] = "application/json; charset=utf-8";
		}
		const frame = encodeFrame({ seq, status: result.status, headers: innerHeaders }, payload);
		res.statusCode = 200;
		res.setHeader("Content-Type", "application/octet-stream");
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
		res.end(seal(session.key, frame, AAD.response(seq)));
	}

	/**
	 * The profile passphrase, sent by one browser session through the sealed
	 * channel. Wrong guesses are limited across all sessions; each one also
	 * costs a scrypt run.
	 */
	async #unlock(session: Session, request: ApiRequest): Promise<ApiResult> {
		const unlock = this.#options.unlock;
		if (!unlock || request.method !== "POST") throw new HttpError(404, "Not found.");
		const now = Date.now();
		this.#failedUnlocks = this.#failedUnlocks.filter((at) => now - at < UNLOCK_WINDOW_MS);
		if (this.#failedUnlocks.length >= UNLOCK_FAILURES) {
			throw new HttpError(429, "Too many wrong passphrases; wait a few minutes.");
		}
		const body = await this.#readJson(request);
		const passphrase = body.passphrase;
		if (typeof passphrase !== "string" || !passphrase || passphrase.length > PASSPHRASE_LIMIT) {
			throw new HttpError(400, "Enter the profile passphrase.");
		}
		let service: ChatService;
		try {
			service = await unlock(passphrase);
		} catch (error) {
			if (error instanceof CliError && error.code === "PROFILE_LOCKED") {
				this.#failedUnlocks.push(Date.now());
				throw new HttpError(403, "Wrong profile passphrase.");
			}
			throw new HttpError(502, `Could not open the LINE session: ${errorMessage(error)}`);
		}
		if (!this.#service) {
			this.#service = service;
			this.#attach(service);
		}
		session.unlocked = true;
		return { status: 204 };
	}

	async #route(request: ApiRequest): Promise<ApiResult> {
		const { method, url } = request;
		const parts = url.pathname.slice("/api/".length).split("/");
		const [resource, id, action] = parts;
		if (parts.length > 3) throw new HttpError(404, "Not found.");

		if (resource === "state" && !id && method === "GET") {
			const me = this.#svc.me;
			return {
				status: 200,
				json: {
					version: this.#options.version,
					me: { mid: me.mid, displayName: me.displayName },
					square: this.#svc.options.square,
					reactions: REACTIONS,
					maxUploadBytes: this.#maxUpload,
					conversations: this.#svc.book.list().map(conversationDto),
				},
			};
		}
		if (resource === "chats" && id) {
			const mid = this.#chatMid(id);
			if (action === "messages" && method === "GET") {
				return {
					status: 200,
					json: await this.chatMessages(mid, url.searchParams.has("refresh")),
				};
			}
			if (action === "messages" && method === "POST") return await this.#send(request, mid);
			if (action === "media" && method === "POST") return await this.#upload(request, mid);
			if (action === "read" && method === "POST") {
				await this.markRead(mid);
				return { status: 204 };
			}
		}
		if (resource === "mcp") return await this.#mcpRoute(request, id, action);
		if (resource === "stickers" && id && !action && method === "GET") {
			return await this.#sticker(id, url.searchParams.has("animated"));
		}
		if (resource === "messages" && id) {
			if (!action && method === "DELETE") {
				const entry = this.#entry(id);
				if (!entry.mine) throw new HttpError(403, "Only your own messages can be unsent.");
				await this.#svc.unsend(entry);
				this.#broadcast("removed", { ref: entry.ref, chatMid: entry.chatMid });
				return { status: 204 };
			}
			if (action === "reactions" && method === "POST") {
				const entry = this.#entry(id);
				const body = await this.#readJson(request);
				await this.react(entry.ref, body.type as MessageReactionType);
				return { status: 204 };
			}
			if (action === "media" && method === "GET") {
				return await this.#media(this.#entry(id), url.searchParams.has("download"));
			}
		}
		throw new HttpError(404, "Not found.");
	}

	#openStream(req: IncomingMessage, res: ServerResponse, session?: Session): void {
		res.statusCode = 200;
		res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("X-Accel-Buffering", "no");
		res.flushHeaders();
		res.write("retry: 3000\n\n");
		const stream: Stream = { res, ...(session ? { session } : {}), sent: 0 };
		this.#streams.add(stream);
		req.on("close", () => this.#streams.delete(stream));
	}

	/**
	 * The settings page's MCP connections: list them, make one (its token and
	 * URL are in this one response only) and revoke one.
	 */
	async #mcpRoute(
		request: ApiRequest,
		collection: string | undefined,
		id: string | undefined,
	): Promise<ApiResult> {
		const mcp = this.#mcp;
		const { method } = request;
		if (!collection && method === "GET") {
			return {
				status: 200,
				json: {
					available: Boolean(mcp?.url),
					url: mcp?.url ?? null,
					connections: mcp?.store.list() ?? [],
				},
			};
		}
		if (collection !== "connections" || !mcp) throw new HttpError(404, "Not found.");
		if (!id && method === "POST") {
			const body = await this.#readJson(request);
			try {
				const { connection, token } = await mcp.store.create(body);
				return {
					status: 201,
					json: { connection, token, url: mcp.url ? `${mcp.url}/${token}` : null },
				};
			} catch (error) {
				if (error instanceof McpConnectionError) throw new HttpError(400, error.message);
				throw error;
			}
		}
		if (id && method === "DELETE") {
			if (!(await mcp.store.revoke(decodeURIComponent(id)))) {
				throw new HttpError(404, "That connection no longer exists.");
			}
			return { status: 204 };
		}
		throw new HttpError(404, "Not found.");
	}

	// ------------------------------------------------------------ shared with MCP
	// The browser API and the MCP endpoint both go through these, so a message
	// sent or read either way reaches every open tab the same way.

	/** The signed-in LINE account; undefined while the profile is locked. */
	get account(): { mid?: string; displayName?: string } | undefined {
		return this.#service?.me;
	}

	/** Every known chat, most recent first. */
	conversations(): ConversationDto[] {
		return this.#svc.book.list().map(conversationDto);
	}

	/** A loaded message by its ref. */
	message(ref: number): MessageDto | undefined {
		const entry = Number.isInteger(ref) ? this.#svc.entry(ref) : undefined;
		return entry ? this.#dto(entry) : undefined;
	}

	/** A chat and its messages, loading its history the first time (or on refresh). */
	async chatMessages(
		mid: string,
		refresh = false,
	): Promise<{ conversation: ConversationDto; messages: MessageDto[] }> {
		if (!MID_PATTERN.test(mid)) throw new HttpError(400, "Invalid chat id.");
		const conversation = await this.#svc.conversationFor(mid);
		if (refresh || !this.#loaded.has(mid)) {
			let pending = this.#loading.get(mid);
			if (!pending) {
				pending = this.#svc
					.history(conversation, this.#options.historySize)
					.then(() => {
						this.#loaded.add(mid);
					})
					.finally(() => this.#loading.delete(mid));
				this.#loading.set(mid, pending);
			}
			await pending;
		}
		return {
			conversation: conversationDto(conversation),
			messages: this.#svc.messages(mid).map((entry) => this.#dto(entry)),
		};
	}

	async #send(request: ApiRequest, mid: string): Promise<ApiResult> {
		const body = await this.#readJson(request);
		const text = typeof body.text === "string" ? body.text : "";
		const replyTo = body.replyTo === undefined ? undefined : Number(body.replyTo);
		return { status: 201, json: { message: await this.sendText(mid, text, replyTo) } };
	}

	/** Send a text message, optionally as a reply to a message in the same chat. */
	async sendText(mid: string, text: string, replyTo?: number): Promise<MessageDto | undefined> {
		if (!MID_PATTERN.test(mid)) throw new HttpError(400, "Invalid chat id.");
		if (!text.trim()) throw new HttpError(400, "Message text is empty.");
		if (text.length > TEXT_LIMIT) throw new HttpError(400, "Message text is too long.");
		let relatedMessageId: string | undefined;
		if (replyTo !== undefined) {
			const target = this.#entry(String(replyTo));
			if (target.chatMid !== mid || !target.id) {
				throw new HttpError(400, "That message cannot be replied to here.");
			}
			relatedMessageId = target.id;
		}
		const entry = await this.#svc.sendText(mid, text, relatedMessageId);
		const conversation = this.#svc.book.get(mid);
		if (entry && conversation) {
			// Other open tabs see the message too.
			this.#broadcast("message", {
				message: this.#dto(entry),
				conversation: conversationDto(conversation),
				edited: false,
			});
		}
		return entry ? this.#dto(entry) : undefined;
	}

	/** Send a picture that is already in memory (MCP line_send_image). */
	async sendImage(mid: string, bytes: Buffer, type: string, filename: string): Promise<void> {
		if (!MID_PATTERN.test(mid)) throw new HttpError(400, "Invalid chat id.");
		const conversation = await this.#svc.conversationFor(mid);
		const blob = new Blob([new Uint8Array(bytes)], { type });
		await this.#svc.sendBlob(conversation, blob, filename);
	}

	async react(ref: number, type: MessageReactionType): Promise<void> {
		const entry = this.#entry(String(ref));
		if (!REACTIONS.includes(type)) throw new HttpError(400, "Unknown reaction.");
		await this.#svc.react(entry, type);
	}

	/** Mark a chat as read on LINE and in every open tab. */
	async markRead(mid: string): Promise<void> {
		if (!MID_PATTERN.test(mid)) throw new HttpError(400, "Invalid chat id.");
		await this.#svc.markRead(mid);
		const conversation = this.#svc.book.get(mid);
		if (conversation) this.#broadcast("conversation", conversationDto(conversation));
	}

	/** A media message's content and its media type. */
	async media(ref: number): Promise<{ message: MessageDto; type: string; bytes: Buffer }> {
		const entry = this.#entry(String(ref));
		if (!MEDIA_CONTENT_TYPES.has(entry.contentType)) {
			throw new HttpError(404, "This message has no media.");
		}
		const blob = await this.#svc.media(entry);
		return {
			message: this.#dto(entry),
			type: (blob.type || "application/octet-stream").split(";")[0]!.trim().toLowerCase(),
			bytes: Buffer.from(await blob.arrayBuffer()),
		};
	}

	/** Be told about every message LINE delivers. Returns the unsubscribe function. */
	onMessage(listener: (message: LiveMessage) => void): () => void {
		this.#messageListeners.add(listener);
		return () => {
			this.#messageListeners.delete(listener);
		};
	}

	async #upload(request: ApiRequest, mid: string): Promise<ApiResult> {
		const type = request.header("content-type") ?? "";
		if (!/^[a-z]+\/[0-9a-z.+-]+$/i.test(type.split(";")[0]!.trim())) {
			throw new HttpError(415, "Send the file with its media type as Content-Type.");
		}
		const filename = cleanFilename(request.header("x-filename"));
		const data = await request.body(this.#maxUpload);
		if (!data.length) throw new HttpError(400, "The file is empty.");
		const conversation = await this.#svc.conversationFor(mid);
		const blob = new Blob([new Uint8Array(data)], { type: type.split(";")[0]!.trim() });
		const sent = await this.#svc.sendBlob(conversation, blob, filename);
		return { status: 201, json: sent };
	}

	/** Download one sticker image from the CDN, remembering recent ones. */
	#fetchSticker(url: string): Promise<Buffer | undefined> {
		const cached = this.#stickers.get(url);
		if (cached) {
			// Refresh its place in the LRU order.
			this.#stickers.delete(url);
			this.#stickers.set(url, cached);
			return cached;
		}
		const fetcher = this.#options.fetch ?? fetch;
		const pending = (async () => {
			const response = await fetcher(url, { signal: AbortSignal.timeout(10_000) });
			if (!response.ok) return undefined;
			if (!(response.headers.get("content-type") ?? "image/png").startsWith("image/")) {
				return undefined;
			}
			const bytes = Buffer.from(await response.arrayBuffer());
			return bytes.length <= STICKER_BYTES_LIMIT ? bytes : undefined;
		})().catch(() => undefined);
		this.#stickers.set(url, pending);
		// Failures are not worth remembering: a later request may succeed.
		void pending.then((bytes) => {
			if (!bytes && this.#stickers.get(url) === pending) this.#stickers.delete(url);
		});
		while (this.#stickers.size > STICKER_CACHE_SIZE) {
			this.#stickers.delete(this.#stickers.keys().next().value!);
		}
		return pending;
	}

	/**
	 * Sticker images come from LINE's CDN through the backend, so the page keeps
	 * a self-only CSP and the browser never talks to LINE itself. An animated
	 * sticker falls back to its still image when the animation is missing.
	 */
	async #sticker(id: string, animated: boolean): Promise<ApiResult> {
		if (!/^\d{1,15}$/.test(id)) throw new HttpError(400, "Invalid sticker id.");
		const bytes =
			(animated ? await this.#fetchSticker(stickerUrl(id, true)) : undefined) ??
			(await this.#fetchSticker(stickerUrl(id, false)));
		if (!bytes) throw new HttpError(404, "Sticker not available.");
		return {
			status: 200,
			bytes,
			headers: {
				// The CDN serves PNG and APNG; label it ourselves instead of trusting the response.
				"Content-Type": "image/png",
				"Content-Security-Policy": "default-src 'none'; sandbox",
				"Cache-Control": "private, max-age=604800, immutable",
			},
		};
	}

	async #media(entry: ChatEntry, download: boolean): Promise<ApiResult> {
		if (!MEDIA_CONTENT_TYPES.has(entry.contentType)) {
			throw new HttpError(404, "This message has no media.");
		}
		const blob = await this.#svc.media(entry);
		const reported = (blob.type || "application/octet-stream").split(";")[0]!.trim().toLowerCase();
		const inline = !download && INLINE_MEDIA.has(reported);
		const filename = `line-${entry.id ?? entry.ref}.${extensionForMime(reported)}`;
		return {
			status: 200,
			bytes: Buffer.from(await blob.arrayBuffer()),
			headers: {
				"Content-Type": inline ? reported : "application/octet-stream",
				"Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${filename}"`,
				// The bytes come from other LINE users: never let them run as a page.
				"Content-Security-Policy": "default-src 'none'; sandbox",
				"Cache-Control": "private, max-age=86400",
			},
		};
	}
}
