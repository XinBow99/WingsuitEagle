import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CliError } from "./errors.ts";
import { serialize } from "./output.ts";
import { linejsHome } from "./paths.ts";
import {
	createProfileKey,
	isEncryptedProfile,
	type ProfileKey,
	rewrapProfileKey,
	type ScryptParams,
	sealProfile,
	unsealProfile,
	verifyProfilePassphrase,
} from "./profile-crypto.ts";

export type StorageValue = string | number | boolean | null | Record<string, unknown>;

/**
 * Supplies the passphrase of an encrypted profile. Called only when the file
 * turns out to be encrypted; undefined means none is available.
 */
export type PassphraseSource = (profile: {
	path: string;
	name: string;
}) => Promise<string | undefined>;

export interface ProfileHeader {
	path: string;
	name: string;
	encrypted: boolean;
}

/**
 * Look at a profile file without decrypting it. Returns undefined when the file
 * does not exist; throws PROFILE_INVALID when it is not a JSON object.
 */
export async function inspectProfile(
	path: string,
	fallbackName = "default",
): Promise<ProfileHeader | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new CliError("PROFILE_INVALID", `Could not read profile: ${path}`, { cause: error });
	}
	let raw: Record<string, unknown>;
	try {
		raw = ensureObject(JSON.parse(text), path);
	} catch (error) {
		if (error instanceof CliError) throw error;
		throw new CliError("PROFILE_INVALID", `Could not read profile: ${path}`, { cause: error });
	}
	return {
		path,
		name: typeof raw.name === "string" ? raw.name : fallbackName,
		encrypted: isEncryptedProfile(raw),
	};
}

export const PROFILE_VERSION = 1;

export interface ProfileAccount {
	mid?: string;
	displayName?: string;
	statusMessage?: string;
}

export interface ProfileLogin {
	method: "qr" | "password" | "token";
	at: string;
}

export interface ProfileFile {
	version: number;
	name: string;
	createdAt: string;
	updatedAt: string;
	device: string;
	appVersion?: string;
	endpoint?: string;
	authToken?: string;
	account?: ProfileAccount;
	/** Last successfully fetched LINE profile, used when --check-session is off. */
	profile?: Record<string, unknown>;
	profileUpdatedAt?: string;
	login?: ProfileLogin;
	storage: Record<string, StorageValue>;
	[key: string]: unknown;
}

export interface ProfileSummary {
	name: string;
	path: string;
	device?: string;
	appVersion?: string;
	endpoint?: string;
	authToken: boolean;
	/** The file is encrypted at rest. */
	encrypted: boolean;
	/** Listed without its passphrase: the other fields are unknown. */
	locked?: boolean;
	profileCached: boolean;
	profileUpdatedAt?: string;
	mid?: string;
	displayName?: string;
	createdAt?: string;
	updatedAt?: string;
	login?: ProfileLogin;
}

function ensureObject(value: unknown, path: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new CliError("PROFILE_INVALID", `Profile is not a JSON object: ${path}`);
	}
	return value as Record<string, unknown>;
}

function ensureStorage(value: unknown, path: string): Record<string, StorageValue> {
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new CliError("PROFILE_INVALID", `Profile storage is not an object: ${path}`);
	}
	return value as Record<string, StorageValue>;
}

function tokenExpiry(storage: Record<string, StorageValue>): {
	expiresAt: string | null;
	expired: boolean | null;
} {
	const raw = storage.expire;
	const value = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
	if (!Number.isFinite(value) || value <= 0) return { expiresAt: null, expired: null };
	// LINE stores epoch seconds; also accept epoch milliseconds.
	const milliseconds = value < 1e12 ? value * 1000 : value;
	const date = new Date(milliseconds);
	if (Number.isNaN(date.getTime())) return { expiresAt: null, expired: null };
	return { expiresAt: date.toISOString(), expired: Date.now() >= milliseconds };
}

export class ProfileStore {
	readonly path: string;
	readonly name: string;
	data: ProfileFile;
	#chain: Promise<void> = Promise.resolve();
	#lastError: unknown;
	/** Set when the file is encrypted at rest; every save re-encrypts with it. */
	#key: ProfileKey | undefined;

	private constructor(path: string, name: string, data: ProfileFile, key?: ProfileKey) {
		this.path = path;
		this.name = name;
		this.data = data;
		this.#key = key;
	}

	/**
	 * Open a profile. An encrypted file asks `passphrase` for its passphrase and
	 * fails with PROFILE_LOCKED when there is none or it is wrong.
	 */
	static async open(
		path: string,
		options: { create?: boolean; name?: string; passphrase?: PassphraseSource } = {},
	): Promise<ProfileStore> {
		const now = new Date().toISOString();
		let data: ProfileFile;
		let key: ProfileKey | undefined;
		try {
			const text = await readFile(path, "utf8");
			let raw = ensureObject(JSON.parse(text), path);
			if (isEncryptedProfile(raw)) {
				const name = typeof raw.name === "string" ? raw.name : (options.name ?? "default");
				const passphrase = await options.passphrase?.({ path, name });
				if (!passphrase) {
					throw new CliError("PROFILE_LOCKED", `Profile is encrypted: ${path}`, {
						details: {
							path,
							hint: "Pass --passphrase-file <file>, set LINEJS_PROFILE_PASSPHRASE_FILE or LINEJS_PROFILE_PASSPHRASE, or run in a terminal to be asked.",
						},
					});
				}
				const unlocked = await unsealProfile(raw, passphrase, path);
				key = unlocked.key;
				raw = ensureObject(JSON.parse(unlocked.json), path);
			}
			const storage = ensureStorage(raw.storage, path);
			data = {
				...raw,
				version: typeof raw.version === "number" ? raw.version : PROFILE_VERSION,
				name: typeof raw.name === "string" ? raw.name : (options.name ?? "default"),
				createdAt: typeof raw.createdAt === "string" ? raw.createdAt : now,
				updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
				device: typeof raw.device === "string" ? raw.device : "ANDROIDSECONDARY",
				authToken: typeof raw.authToken === "string" ? raw.authToken : undefined,
				storage,
			} as ProfileFile;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				if (error instanceof CliError) throw error;
				throw new CliError("PROFILE_INVALID", `Could not read profile: ${path}`, {
					cause: error,
				});
			}
			if (!options.create) {
				throw new CliError("PROFILE_NOT_FOUND", `Profile not found: ${path}`, {
					details: { path, hint: "Run `line auth login` first." },
				});
			}
			data = {
				version: PROFILE_VERSION,
				name: options.name ?? "default",
				createdAt: now,
				updatedAt: now,
				device: "ANDROIDSECONDARY",
				storage: {},
			};
		}
		return new ProfileStore(path, data.name, data, key);
	}

	/** True when the file is (or, from the next save on, will be) encrypted. */
	get encrypted(): boolean {
		return Boolean(this.#key);
	}

	/**
	 * Encrypt the profile with a new passphrase from the next save on. An
	 * encrypted profile keeps its data key; only the passphrase wrapping changes.
	 */
	async useEncryption(passphrase: string, params?: ScryptParams): Promise<void> {
		this.#key = this.#key
			? await rewrapProfileKey(this.#key, passphrase, this.name, params)
			: await createProfileKey(passphrase, this.name, params);
	}

	/** True when `passphrase` unlocks this (encrypted) profile. */
	async checkPassphrase(passphrase: string): Promise<boolean> {
		if (!this.#key) return false;
		return await verifyProfilePassphrase(this.#key, this.name, passphrase);
	}

	/** Store the profile as plain JSON from the next save on. */
	disableEncryption(): void {
		this.#key = undefined;
	}

	/** The decrypted profile as JSON text. Treat it as a secret. */
	plaintext(): string {
		return `${JSON.stringify(this.data, null, "\t")}\n`;
	}

	#scheduleWrite(): Promise<void> {
		const json = JSON.stringify(this.data, null, "\t");
		const snapshot = this.#key
			? JSON.stringify(sealProfile(this.#key, this.name, json), null, "\t")
			: json;
		const run = this.#chain.then(async () => {
			const directory = dirname(this.path);
			await mkdir(directory, { recursive: true, mode: 0o700 });
			const temporary = join(directory, `.${this.name}.${process.pid}.${randomUUID()}.tmp`);
			await writeFile(temporary, `${snapshot}\n`, { encoding: "utf8", mode: 0o600 });
			await rename(temporary, this.path);
			await chmod(this.path, 0o600).catch(() => {});
		});
		this.#chain = run.catch((error) => {
			this.#lastError = error;
		});
		return run;
	}

	async save(): Promise<void> {
		this.data.updatedAt = new Date().toISOString();
		await this.#scheduleWrite();
	}

	async flush(): Promise<void> {
		await this.#chain;
		if (this.#lastError) {
			const error = this.#lastError;
			this.#lastError = undefined;
			throw new CliError("INTERNAL", `Could not write profile: ${this.path}`, {
				cause: error,
			});
		}
	}

	setAuthToken(token: string): Promise<void> {
		this.data.authToken = token;
		return this.save();
	}

	setAccount(account: ProfileAccount): Promise<void> {
		this.data.account = { ...this.data.account, ...account };
		return this.save();
	}

	/** Cache the full profile so non-checking commands can work offline. */
	setCachedProfile(profile: Record<string, unknown>, account?: ProfileAccount): Promise<void> {
		this.data.profile = serialize(profile) as Record<string, unknown>;
		this.data.profileUpdatedAt = new Date().toISOString();
		if (account) this.data.account = { ...this.data.account, ...account };
		return this.save();
	}

	setLogin(method: ProfileLogin["method"]): Promise<void> {
		this.data.login = { method, at: new Date().toISOString() };
		return this.save();
	}

	setDevice(device: string, appVersion?: string): Promise<void> {
		this.data.device = device;
		if (appVersion) this.data.appVersion = appVersion;
		return this.save();
	}

	getStorage(key: string): StorageValue | undefined {
		return this.data.storage[key];
	}

	async setStorage(key: string, value: StorageValue): Promise<void> {
		this.data.storage[key] = value;
		await this.save();
	}

	async deleteStorage(key: string): Promise<void> {
		delete this.data.storage[key];
		await this.save();
	}

	async clearStorage(): Promise<void> {
		this.data.storage = {};
		await this.save();
	}

	get authToken(): string | undefined {
		return this.data.authToken;
	}

	tokenExpiry(): { expiresAt: string | null; expired: boolean | null } {
		return tokenExpiry(this.data.storage);
	}

	summary(): ProfileSummary {
		return {
			name: this.data.name,
			path: this.path,
			device: this.data.device,
			appVersion: this.data.appVersion,
			endpoint: this.data.endpoint,
			authToken: Boolean(this.data.authToken),
			encrypted: this.encrypted,
			profileCached: Boolean(this.data.profile),
			profileUpdatedAt: this.data.profileUpdatedAt,
			mid: this.data.account?.mid,
			displayName: this.data.account?.displayName,
			createdAt: this.data.createdAt,
			updatedAt: this.data.updatedAt,
			login: this.data.login,
		};
	}

	async delete(): Promise<void> {
		await rm(this.path, { force: true });
	}
}

export interface ProfileListEntry extends ProfileSummary {
	file: string;
	error?: string;
}

export async function listProfiles(
	env: NodeJS.ProcessEnv = process.env,
): Promise<{ home: string; profiles: ProfileListEntry[] }> {
	const home = linejsHome(env);
	let files: string[];
	try {
		files = await readdir(home);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { home, profiles: [] };
		}
		throw error;
	}
	const profiles: ProfileListEntry[] = [];
	for (const file of files.filter((entry) => entry.endsWith(".json")).sort()) {
		const path = join(home, file);
		try {
			const header = await inspectProfile(path, file.slice(0, -5));
			if (header?.encrypted) {
				// Listing never asks for passphrases: only the name is in the clear.
				profiles.push({
					name: header.name,
					path,
					authToken: false,
					encrypted: true,
					locked: true,
					profileCached: false,
					file,
				});
				continue;
			}
			const store = await ProfileStore.open(path, { name: file.slice(0, -5) });
			profiles.push({ ...store.summary(), file });
		} catch (error) {
			profiles.push({
				name: file.slice(0, -5),
				path,
				authToken: false,
				encrypted: false,
				profileCached: false,
				file,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { home, profiles };
}
