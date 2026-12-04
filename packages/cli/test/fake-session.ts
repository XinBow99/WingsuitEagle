import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { TalkMessage } from "@evex-dev/linejs";
import { ChatService } from "../src/tui/service.ts";

/** A LINE client double: two groups, one friend, and a message that arrives on listen. */
export const ME = `u${"0".repeat(32)}`;
export const ALICIA = `u${"2".repeat(32)}`;
export const FAMILY = `c${"a".repeat(32)}`;
export const CJK_GROUP = `c${"b".repeat(32)}`;

export function createFakeSession() {
	const sent: Array<Record<string, unknown>> = [];
	const listenCalls: unknown[] = [];
	/** Read receipts, reactions and unsends sent to LINE, in order. */
	const calls: Array<{ method: string; request: Record<string, unknown> }> = [];
	const uploads: Array<{
		oType: string;
		to: string;
		filename: string;
		type: string;
		size: number;
	}> = [];
	const emitter = new EventEmitter();
	const base = {
		profile: { mid: ME, displayName: "Me" },
		obs: {
			async uploadMediaByE2EE(request: {
				data: Blob;
				oType: string;
				to: string;
				filename: string;
			}) {
				uploads.push({
					oType: request.oType,
					to: request.to,
					filename: request.filename,
					type: request.data.type,
					size: request.data.size,
				});
			},
		},
		async getReqseq() {
			return 1;
		},
		talk: {
			async sendChatChecked(request: Record<string, unknown>) {
				calls.push({ method: "sendChatChecked", request });
			},
			async react(request: Record<string, unknown>) {
				calls.push({ method: "react", request });
			},
			async unsendMessage(request: Record<string, unknown>) {
				calls.push({ method: "unsendMessage", request });
			},
			async sendMessage(request: Record<string, unknown>) {
				sent.push(request);
				return {
					id: `sent-${sent.length}`,
					from: ME,
					to: request.to,
					toType: "GROUP",
					contentType: "NONE",
					text: request.text,
					createdTime: Date.now(),
				};
			},
		},
	};
	const client = {
		base,
		on: emitter.on.bind(emitter),
		off: emitter.off.bind(emitter),
		emit: emitter.emit.bind(emitter),
		async fetchJoinedChats() {
			return [
				{ mid: FAMILY, name: "Family" },
				{ mid: CJK_GROUP, name: "家族群組🎉\u001b[31m" },
			];
		},
		async fetchUsers() {
			return [{ mid: ALICIA, raw: { targetProfileDetail: { profileName: "Alicia" } } }];
		},
		async fetchJoinedSquareChats() {
			return [];
		},
		async getUser(mid: string) {
			return { mid, raw: { targetProfileDetail: { profileName: `User ${mid.slice(0, 3)}` } } };
		},
		async getChat(mid: string) {
			assert.equal(mid, FAMILY);
			return {
				mid,
				name: "Family",
				async fetchMessages() {
					return [
						talk({
							id: "1001",
							from: ALICIA,
							to: FAMILY,
							toType: "GROUP",
							text: "dinner? 今晚吃什麼",
							createdTime: Date.now() - 60_000,
						}),
					];
				},
			};
		},
		listen(options: unknown) {
			listenCalls.push(options);
			// A 1:1 message arrives before any chat is open.
			emitter.emit(
				"message",
				talk({
					id: "in1",
					from: ALICIA,
					to: ME,
					toType: "USER",
					text: "yo",
					createdTime: Date.now(),
				}),
			);
		},
	};
	function talk(raw: Record<string, unknown>): TalkMessage {
		return new TalkMessage({
			raw: { contentType: "NONE", ...raw } as never,
			client: client as never,
		});
	}
	const service = new ChatService(
		{ client: client as never, base: base as never },
		{ square: false, e2ee: true, cwd: process.cwd() },
	);
	/** Push a message through the live event stream, as LINE would. */
	function deliver(raw: Record<string, unknown>): void {
		emitter.emit("message", talk(raw));
	}
	return { client, base, sent, calls, listenCalls, uploads, service, deliver };
}

export async function waitFor(check: () => boolean, label: string): Promise<void> {
	const deadline = Date.now() + 3000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
