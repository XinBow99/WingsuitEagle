// Types for secure.js, so the TypeScript tests can import the browser module.
export declare const PROTOCOL: string;
export declare class ChannelError extends Error {
	constructor(status: number, message: string);
	status: number;
}
export type Fetcher = (path: string, init: RequestInit) => Promise<Response>;
export interface SecureResponse {
	status: number;
	headers: Record<string, string>;
	body: Uint8Array;
}
export declare function encryptionAvailable(): boolean;
export declare function toBase64(bytes: Uint8Array): string;
export declare function fromBase64(text: string): Uint8Array;
export declare function seal(
	key: CryptoKey,
	plaintext: Uint8Array,
	aad: string,
): Promise<Uint8Array>;
export declare function open(key: CryptoKey, frame: Uint8Array, aad: string): Promise<Uint8Array>;
export declare function encodeFrame(header: unknown, body?: Uint8Array): Uint8Array;
export declare function decodeFrame(frame: Uint8Array): { header: any; body: Uint8Array };
export declare function handshake(token: string, fetcher?: Fetcher): Promise<CryptoKey>;
export declare class SecureChannel {
	constructor(key: CryptoKey, fetcher?: Fetcher);
	request(
		method: string,
		path: string,
		options?: { headers?: Record<string, string>; body?: Uint8Array },
	): Promise<SecureResponse>;
	resetEvents(): void;
	openEvent(data: string): Promise<{ type: string; data: any }>;
}
