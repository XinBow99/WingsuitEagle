import {
	createCipheriv,
	createDecipheriv,
	createECDH,
	createHash,
	hkdfSync,
	randomBytes,
} from "node:crypto";

/**
 * Application-layer encryption between the web frontend and `line serve`.
 *
 * The browser half lives in `web/secure.js` (WebCrypto) and must stay
 * byte-for-byte compatible with this file:
 *
 * 1. Handshake. Both sides create an ephemeral ECDH P-256 key pair and swap
 *    raw public keys. The session key is
 *    `HKDF-SHA256(ikm = ECDH secret, salt = SHA-256("linejs-web/1 token:" + token),
 *    info = "linejs-web/1 session" || clientKey || serverKey)`, 32 bytes, used
 *    for AES-256-GCM. Mixing in the token means only someone who knows it can
 *    finish the handshake, and the token itself never crosses the wire. Each
 *    side then proves it holds the key with a short sealed message
 *    ("confirm-client" / "confirm-server"), so the browser also knows it is
 *    talking to the real server.
 * 2. Sealed frames: `iv (12 bytes) || ciphertext || GCM tag (16 bytes)`, with a
 *    purpose string as additional data, so a request can never be replayed as a
 *    response or an event.
 * 3. Requests carry a sequence number (microseconds since the epoch, strictly
 *    increasing per page). The server refuses numbers it has seen or that fall
 *    behind its replay window. A response's additional data names the request's
 *    sequence number, so responses cannot be swapped.
 */
export const PROTOCOL = "linejs-web/1";
export const AAD = {
	request: `${PROTOCOL} req`,
	response: (seq: number) => `${PROTOCOL} res ${seq}`,
	event: `${PROTOCOL} evt`,
	confirmClient: (id: string) => `${PROTOCOL} confirm-client ${id}`,
	confirmServer: (id: string) => `${PROTOCOL} confirm-server ${id}`,
} as const;

const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Requests may arrive out of order within this window (2 minutes, in µs). */
const REPLAY_WINDOW = 120_000_000;

export class ChannelError extends Error {}

/** Server half of the handshake: returns our public key and the session key. */
export function deriveServerKey(
	clientKey: Buffer,
	token: string,
): { serverKey: Buffer; key: Buffer } {
	if (clientKey.length !== 65 || clientKey[0] !== 0x04) {
		throw new ChannelError("Expected an uncompressed P-256 public key.");
	}
	const ecdh = createECDH("prime256v1");
	const serverKey = ecdh.generateKeys();
	let shared: Buffer;
	try {
		shared = ecdh.computeSecret(clientKey);
	} catch {
		throw new ChannelError("Invalid public key.");
	}
	const salt = createHash("sha256").update(`${PROTOCOL} token:${token}`).digest();
	const info = Buffer.concat([Buffer.from(`${PROTOCOL} session`), clientKey, serverKey]);
	const key = Buffer.from(hkdfSync("sha256", shared, salt, info, 32));
	return { serverKey, key };
}

export function seal(key: Buffer, plaintext: Uint8Array, aad: string): Buffer {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(Buffer.from(aad));
	const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return Buffer.concat([iv, body, cipher.getAuthTag()]);
}

export function open(key: Buffer, frame: Uint8Array, aad: string): Buffer {
	if (frame.length < IV_BYTES + TAG_BYTES) throw new ChannelError("Sealed frame is too short.");
	const bytes = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
	const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, IV_BYTES));
	decipher.setAAD(Buffer.from(aad));
	decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
	try {
		return Buffer.concat([
			decipher.update(bytes.subarray(IV_BYTES, bytes.length - TAG_BYTES)),
			decipher.final(),
		]);
	} catch {
		throw new ChannelError("Could not decrypt: wrong key or tampered data.");
	}
}

/** `u32 header length || header JSON || body bytes`. */
export function encodeFrame(header: unknown, body: Uint8Array = new Uint8Array()): Buffer {
	const json = Buffer.from(JSON.stringify(header));
	const length = Buffer.alloc(4);
	length.writeUInt32BE(json.length);
	return Buffer.concat([length, json, body]);
}

export function decodeFrame(frame: Buffer): { header: Record<string, unknown>; body: Buffer } {
	if (frame.length < 4) throw new ChannelError("Frame is too short.");
	const length = frame.readUInt32BE(0);
	if (4 + length > frame.length) throw new ChannelError("Frame header is truncated.");
	let header: unknown;
	try {
		header = JSON.parse(frame.subarray(4, 4 + length).toString("utf8"));
	} catch {
		throw new ChannelError("Frame header is not JSON.");
	}
	if (!header || typeof header !== "object" || Array.isArray(header)) {
		throw new ChannelError("Frame header is not an object.");
	}
	return { header: header as Record<string, unknown>, body: frame.subarray(4 + length) };
}

/** Rejects request sequence numbers that were already used or are too old. */
export class ReplayGuard {
	#highest = 0;
	readonly #seen = new Set<number>();

	accept(seq: number): boolean {
		if (!Number.isSafeInteger(seq) || seq <= 0) return false;
		if (seq <= this.#highest - REPLAY_WINDOW || this.#seen.has(seq)) return false;
		this.#seen.add(seq);
		if (seq > this.#highest) {
			this.#highest = seq;
			for (const old of this.#seen) if (old <= seq - REPLAY_WINDOW) this.#seen.delete(old);
		}
		return true;
	}
}
