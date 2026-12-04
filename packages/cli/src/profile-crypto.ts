import {
	createCipheriv,
	createDecipheriv,
	randomBytes,
	scrypt,
	timingSafeEqual,
} from "node:crypto";
import { CliError } from "./errors.ts";

/**
 * Encryption at rest for profile files (envelope encryption).
 *
 *   passphrase ──scrypt(salt)──▶ KEK ──AES-256-GCM──▶ wrapped DEK
 *   DEK (random 256-bit) ──AES-256-GCM──▶ the profile JSON
 *
 * Changing the passphrase only re-wraps the DEK. The KEK and the passphrase
 * are never kept; the DEK stays in memory while the profile is open so every
 * save can be re-encrypted (with a fresh IV) without running scrypt again.
 * Only the profile name is left in the clear: the account mid and display
 * name are personal data and are encrypted with the rest.
 */
export const ENCRYPTED_PROFILE_FORMAT = "linejs-profile+enc";
export const ENCRYPTED_PROFILE_VERSION = 1;

export interface ScryptParams {
	/** CPU/memory cost, a power of two. */
	N: number;
	r: number;
	p: number;
}

/** About 128 MiB and a few hundred milliseconds, once per unlock. */
export const DEFAULT_SCRYPT: ScryptParams = { N: 2 ** 17, r: 8, p: 1 };

/** Bounds for parameters read from a file, so a crafted file cannot exhaust memory. */
const SCRYPT_LIMITS = { minN: 2 ** 10, maxN: 2 ** 20, maxR: 32, maxP: 16, maxMemory: 2 ** 29 };

export const MIN_PASSPHRASE_LENGTH = 8;

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface EncryptedProfileFile {
	format: typeof ENCRYPTED_PROFILE_FORMAT;
	version: number;
	name: string;
	kdf: ScryptParams & { alg: "scrypt"; salt: string };
	keys: Array<{ type: "passphrase"; wrapped: string }>;
	/** base64 of iv(12) || ciphertext || tag(16) */
	data: string;
}

/** An unlocked profile key: the DEK plus its passphrase wrapping. */
export interface ProfileKey {
	readonly dek: Buffer;
	readonly kdf: EncryptedProfileFile["kdf"];
	readonly wrapped: string;
}

export function isEncryptedProfile(value: unknown): value is EncryptedProfileFile {
	return (
		Boolean(value) &&
		typeof value === "object" &&
		(value as { format?: unknown }).format === ENCRYPTED_PROFILE_FORMAT
	);
}

function aad(purpose: "key" | "data", name: string): Buffer {
	return Buffer.from(
		`${ENCRYPTED_PROFILE_FORMAT}/${ENCRYPTED_PROFILE_VERSION} ${purpose}\0${name}`,
		"utf8",
	);
}

function seal(key: Buffer, plaintext: Buffer, additional: Buffer): string {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(additional);
	const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
}

/** Returns undefined when the key is wrong or the data was changed. */
function open(key: Buffer, sealed: string, additional: Buffer): Buffer | undefined {
	const bytes = Buffer.from(sealed, "base64");
	if (bytes.length < IV_BYTES + TAG_BYTES) return undefined;
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, IV_BYTES));
		decipher.setAAD(additional);
		decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
		return Buffer.concat([
			decipher.update(bytes.subarray(IV_BYTES, bytes.length - TAG_BYTES)),
			decipher.final(),
		]);
	} catch {
		return undefined;
	}
}

function deriveKek(passphrase: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(
			passphrase.normalize("NFC"),
			salt,
			KEY_BYTES,
			{ N: params.N, r: params.r, p: params.p, maxmem: 256 * params.N * params.r },
			(error, key) => (error ? reject(error) : resolve(key)),
		);
	});
}

function invalid(path: string, reason: string): CliError {
	return new CliError("PROFILE_INVALID", `Encrypted profile is damaged (${reason}): ${path}`);
}

function checkParams(kdf: unknown, path: string): EncryptedProfileFile["kdf"] {
	const value = kdf as Partial<EncryptedProfileFile["kdf"]> | undefined;
	const { N, r, p, salt } = value ?? {};
	if (
		value?.alg !== "scrypt" ||
		typeof salt !== "string" ||
		!Number.isInteger(N) ||
		!Number.isInteger(r) ||
		!Number.isInteger(p) ||
		N! < SCRYPT_LIMITS.minN ||
		N! > SCRYPT_LIMITS.maxN ||
		(N! & (N! - 1)) !== 0 ||
		r! < 1 ||
		r! > SCRYPT_LIMITS.maxR ||
		p! < 1 ||
		p! > SCRYPT_LIMITS.maxP ||
		128 * N! * r! > SCRYPT_LIMITS.maxMemory
	) {
		throw invalid(path, "unsupported key derivation parameters");
	}
	return { alg: "scrypt", N: N!, r: r!, p: p!, salt };
}

export function checkPassphrase(passphrase: string): void {
	if ([...passphrase].length < MIN_PASSPHRASE_LENGTH) {
		throw new CliError(
			"USAGE",
			`The profile passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`,
			{ exitCode: 2 },
		);
	}
}

async function wrap(
	dek: Buffer,
	passphrase: string,
	name: string,
	params: ScryptParams,
): Promise<ProfileKey> {
	const salt = randomBytes(16);
	const kek = await deriveKek(passphrase, salt, params);
	return {
		dek,
		kdf: { alg: "scrypt", ...params, salt: salt.toString("base64") },
		wrapped: seal(kek, dek, aad("key", name)),
	};
}

/** Create a new random DEK protected by `passphrase`. */
export async function createProfileKey(
	passphrase: string,
	name: string,
	params: ScryptParams = DEFAULT_SCRYPT,
): Promise<ProfileKey> {
	checkPassphrase(passphrase);
	return await wrap(randomBytes(KEY_BYTES), passphrase, name, params);
}

/** Protect the same DEK with a new passphrase (and a new salt). */
export async function rewrapProfileKey(
	key: ProfileKey,
	passphrase: string,
	name: string,
	params: ScryptParams = DEFAULT_SCRYPT,
): Promise<ProfileKey> {
	checkPassphrase(passphrase);
	return await wrap(key.dek, passphrase, name, params);
}

/**
 * Check a passphrase against an unlocked key without touching the file: it
 * must unwrap the very data key in use. Costs one scrypt run.
 */
export async function verifyProfilePassphrase(
	key: ProfileKey,
	name: string,
	passphrase: string,
): Promise<boolean> {
	const kek = await deriveKek(passphrase, Buffer.from(key.kdf.salt, "base64"), key.kdf);
	const dek = open(kek, key.wrapped, aad("key", name));
	return Boolean(dek && dek.length === key.dek.length && timingSafeEqual(dek, key.dek));
}

export function sealProfile(key: ProfileKey, name: string, json: string): EncryptedProfileFile {
	return {
		format: ENCRYPTED_PROFILE_FORMAT,
		version: ENCRYPTED_PROFILE_VERSION,
		name,
		kdf: key.kdf,
		keys: [{ type: "passphrase", wrapped: key.wrapped }],
		data: seal(key.dek, Buffer.from(json, "utf8"), aad("data", name)),
	};
}

/** Decrypt a profile file. Throws PROFILE_LOCKED for a wrong passphrase. */
export async function unsealProfile(
	file: EncryptedProfileFile,
	passphrase: string,
	path: string,
): Promise<{ key: ProfileKey; json: string }> {
	if (file.version !== ENCRYPTED_PROFILE_VERSION) {
		throw invalid(path, `unsupported version ${String(file.version)}`);
	}
	if (typeof file.name !== "string" || typeof file.data !== "string") {
		throw invalid(path, "missing fields");
	}
	const kdf = checkParams(file.kdf, path);
	const wrapped = Array.isArray(file.keys)
		? file.keys.find((entry) => entry?.type === "passphrase" && typeof entry.wrapped === "string")
		: undefined;
	if (!wrapped) throw invalid(path, "no passphrase key");

	const kek = await deriveKek(passphrase, Buffer.from(kdf.salt, "base64"), kdf);
	const dek = open(kek, wrapped.wrapped, aad("key", file.name));
	if (!dek || dek.length !== KEY_BYTES) {
		throw new CliError("PROFILE_LOCKED", `Wrong passphrase for profile: ${path}`, {
			details: { path },
		});
	}
	const json = open(dek, file.data, aad("data", file.name));
	if (!json) throw invalid(path, "the data does not match its key");
	return { key: { dek, kdf, wrapped: wrapped.wrapped }, json: json.toString("utf8") };
}
