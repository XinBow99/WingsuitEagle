/**
 * MCP connections made in the web client's settings, like a Discord bot's
 * token: each has a name, scopes, optionally a list of chats, and its own
 * token. Only a SHA-256 of each token is kept, in a file next to the profile,
 * so the file reveals no token and survives restarts. Revoking deletes it.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { MCP_SCOPES, type McpScope } from "./mcp-endpoint.ts";

/** What one token may do. */
export interface McpGrant {
	id: string;
	name: string;
	scopes: ReadonlySet<McpScope>;
	/** Chat MIDs (or, for the --mcp-chats grant, exact names); undefined means every chat. */
	chats?: readonly string[];
}

/** A connection as the settings page sees it: never its token. */
export interface McpConnectionInfo {
	id: string;
	name: string;
	scopes: McpScope[];
	chats: string[] | null;
	createdAt: number;
	lastUsedAt: number | null;
	/** Made by `--mcp` on the command line: shown, but not revocable here. */
	fixed?: boolean;
}

interface StoredConnection {
	id: string;
	name: string;
	scopes: McpScope[];
	chats: string[] | null;
	createdAt: number;
	lastUsedAt: number | null;
	tokenHash: string;
}

const MAX_CONNECTIONS = 32;
const NAME_LIMIT = 60;
const MAX_CHATS = 500;
const MID = /^[a-z][0-9a-f]{32}$/;
/** Tokens made here start with this, so they are easy to spot (and to scan for in leaks). */
export const MCP_TOKEN_PREFIX = "wse_mcp_";

export class McpConnectionError extends Error {}

function hash(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/** The file that keeps the connections of a profile: `default.json` → `default.mcp.json`. */
export function connectionsPath(profilePath: string): string {
	return profilePath.replace(/(\.json)?$/i, ".mcp.json");
}

export class McpConnectionStore {
	readonly #path: string | undefined;
	readonly #connections = new Map<string, StoredConnection>();
	readonly #byHash = new Map<string, StoredConnection>();
	#fixed?: { grant: McpGrant; tokenHash: string; createdAt: number; lastUsedAt: number | null };
	#saving: Promise<void> = Promise.resolve();
	#touchTimer?: NodeJS.Timeout;

	/** `path` undefined keeps connections in memory only (tests). */
	constructor(path?: string) {
		this.#path = path;
	}

	/** Read the saved connections; a missing file means none. */
	async load(): Promise<void> {
		if (!this.#path) return;
		let text: string;
		try {
			text = await readFile(this.#path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const data = JSON.parse(text) as { connections?: StoredConnection[] };
		for (const stored of data.connections ?? []) {
			if (
				typeof stored?.id !== "string" ||
				typeof stored.tokenHash !== "string" ||
				!Array.isArray(stored.scopes)
			) {
				continue;
			}
			this.#connections.set(stored.id, stored);
			this.#byHash.set(stored.tokenHash, stored);
		}
	}

	/** The connection `--mcp` makes from the command line, with its own token. */
	setFixed(token: string, scopes: ReadonlySet<McpScope>, chats?: readonly string[]): void {
		this.#fixed = {
			grant: {
				id: "cli",
				name: "--mcp (command line)",
				scopes,
				...(chats ? { chats } : {}),
			},
			tokenHash: hash(token),
			createdAt: Date.now(),
			lastUsedAt: null,
		};
	}

	/** The grant of a token, or undefined. Records when it was last used. */
	authenticate(token: string): McpGrant | undefined {
		if (!token) return undefined;
		const tokenHash = hash(token);
		const fixed = this.#fixed;
		if (fixed && fixed.tokenHash === tokenHash) {
			fixed.lastUsedAt = Date.now();
			return fixed.grant;
		}
		const stored = this.#byHash.get(tokenHash);
		if (!stored) return undefined;
		stored.lastUsedAt = Date.now();
		this.#saveSoon();
		return {
			id: stored.id,
			name: stored.name,
			scopes: new Set(stored.scopes),
			...(stored.chats ? { chats: stored.chats } : {}),
		};
	}

	list(): McpConnectionInfo[] {
		const list: McpConnectionInfo[] = [];
		const fixed = this.#fixed;
		if (fixed) {
			list.push({
				id: fixed.grant.id,
				name: fixed.grant.name,
				scopes: [...fixed.grant.scopes],
				chats: fixed.grant.chats ? [...fixed.grant.chats] : null,
				createdAt: fixed.createdAt,
				lastUsedAt: fixed.lastUsedAt,
				fixed: true,
			});
		}
		for (const stored of this.#connections.values()) list.push(info(stored));
		return list;
	}

	/** Make a connection and its token; the token is returned once and never stored. */
	async create(input: {
		name?: unknown;
		scopes?: unknown;
		chats?: unknown;
	}): Promise<{ connection: McpConnectionInfo; token: string }> {
		const name = typeof input.name === "string" ? input.name.trim() : "";
		if (!name) throw new McpConnectionError("Give the connection a name.");
		if (name.length > NAME_LIMIT) {
			throw new McpConnectionError(`Keep the name under ${NAME_LIMIT} characters.`);
		}
		if (!Array.isArray(input.scopes)) throw new McpConnectionError("Choose what it may do.");
		const scopes = [...new Set(input.scopes)].filter((scope): scope is McpScope =>
			(MCP_SCOPES as readonly unknown[]).includes(scope),
		);
		if (!scopes.length || scopes.length !== new Set(input.scopes).size) {
			throw new McpConnectionError("Scopes are read, send and send_image.");
		}
		let chats: string[] | null = null;
		if (input.chats !== null && input.chats !== undefined) {
			if (!Array.isArray(input.chats) || !input.chats.every((mid) => typeof mid === "string")) {
				throw new McpConnectionError("Chats must be a list of chat ids.");
			}
			chats = [...new Set(input.chats as string[])];
			if (!chats.length) throw new McpConnectionError("Pick at least one chat.");
			if (chats.length > MAX_CHATS) throw new McpConnectionError("Too many chats.");
			if (!chats.every((mid) => MID.test(mid))) throw new McpConnectionError("Unknown chat id.");
		}
		if (this.#connections.size >= MAX_CONNECTIONS) {
			throw new McpConnectionError("Revoke a connection before making another.");
		}
		const token = MCP_TOKEN_PREFIX + randomBytes(32).toString("base64url");
		const stored: StoredConnection = {
			id: randomUUID(),
			name,
			scopes: MCP_SCOPES.filter((scope) => scopes.includes(scope)),
			chats,
			createdAt: Date.now(),
			lastUsedAt: null,
			tokenHash: hash(token),
		};
		this.#connections.set(stored.id, stored);
		this.#byHash.set(stored.tokenHash, stored);
		await this.#save();
		return { connection: info(stored), token };
	}

	/** Delete a connection; its token stops working at once. */
	async revoke(id: string): Promise<boolean> {
		const stored = this.#connections.get(id);
		if (!stored) return false;
		this.#connections.delete(id);
		this.#byHash.delete(stored.tokenHash);
		await this.#save();
		return true;
	}

	/** Write any pending change (on shutdown). */
	async flush(): Promise<void> {
		if (this.#touchTimer) {
			clearTimeout(this.#touchTimer);
			this.#touchTimer = undefined;
			await this.#save();
		}
		await this.#saving;
	}

	/** "Last used" changes often: write it at most once a minute. */
	#saveSoon(): void {
		if (this.#touchTimer || !this.#path) return;
		this.#touchTimer = setTimeout(() => {
			this.#touchTimer = undefined;
			void this.#save().catch(() => {});
		}, 60_000);
		this.#touchTimer.unref?.();
	}

	#save(): Promise<void> {
		const path = this.#path;
		if (!path) return Promise.resolve();
		const body = JSON.stringify(
			{ version: 1, connections: [...this.#connections.values()] },
			null,
			"\t",
		);
		// One write at a time, each to a temporary file renamed into place.
		this.#saving = this.#saving
			.catch(() => {})
			.then(async () => {
				await mkdir(dirname(path), { recursive: true });
				const temporary = `${path}.${process.pid}.tmp`;
				await writeFile(temporary, `${body}\n`, { mode: 0o600 });
				await rename(temporary, path);
			});
		return this.#saving;
	}
}

function info(stored: StoredConnection): McpConnectionInfo {
	return {
		id: stored.id,
		name: stored.name,
		scopes: [...stored.scopes],
		chats: stored.chats ? [...stored.chats] : null,
		createdAt: stored.createdAt,
		lastUsedAt: stored.lastUsedAt,
	};
}
