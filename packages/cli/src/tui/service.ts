import { SquareMessage, TalkMessage, type Client } from "@evex-dev/linejs";
import type { BaseClient } from "@evex-dev/linejs/base";
import type { MessageReactionType } from "@evex-dev/linejs-types";
import { UsageError, errorMessage } from "../errors.ts";
import { extensionForMime, readFileAsBlob, writeBinaryFile } from "../files.ts";
import { asRecord, fetchTalkMessages, userSummary } from "../commands/shared.ts";
import { type Conversation, ConversationBook } from "./conversations.ts";
import { describeContent, toEpochMs } from "./format.ts";
import { RefTable } from "./refs.ts";
import { sanitize } from "./text.ts";

export type MessageHandle =
	| { kind: "talk"; chatMid: string; message: TalkMessage }
	| { kind: "square"; chatMid: string; message: SquareMessage };

/** One message as the terminal clients show it. */
export interface ChatEntry {
	/** Short reference number (`#12`). */
	ref: number;
	chatMid: string;
	id?: string;
	/** Epoch milliseconds. */
	at: number;
	senderMid: string;
	sender: string;
	/** Sanitized, display-ready body (`[Sticker]` labels for non-text). */
	body: string;
	contentType: string;
	mine: boolean;
	edited: boolean;
	/** Set for sticker messages: the sticker id and whether it is animated. */
	sticker?: StickerRef;
	/** LINE id of the message this one replies to. */
	replyToId?: string;
	handle: MessageHandle;
}

/** The replied-to message id, when a raw LINE message is a reply. */
export function replyTarget(raw: Record<string, unknown>): string | undefined {
	const related = raw.relatedMessageId;
	if (related === undefined || related === null || related === "") return undefined;
	const type = raw.messageRelationType;
	// 3 / "REPLY"; forwards and auto-replies also carry a related id.
	if (type !== 3 && type !== "REPLY") return undefined;
	return String(related);
}

export interface StickerRef {
	id: string;
	packageId?: string;
	animated: boolean;
}

/** Sticker id and options from a message's contentMetadata. */
export function stickerRef(contentType: unknown, metadata: unknown): StickerRef | undefined {
	if (contentType !== "STICKER" || !metadata || typeof metadata !== "object") return undefined;
	const meta = metadata as Record<string, unknown>;
	const id = typeof meta.STKID === "string" ? meta.STKID : undefined;
	if (!id || !/^\d{1,15}$/.test(id)) return undefined;
	// STKOPT is a space-separated flag list: "A" animated, "S" sound, "P" popup.
	const options = typeof meta.STKOPT === "string" ? meta.STKOPT.split(/\s+/) : [];
	return {
		id,
		...(typeof meta.STKPKGID === "string" ? { packageId: meta.STKPKGID } : {}),
		animated: options.includes("A"),
	};
}

export interface IncomingMessage {
	entry: ChatEntry;
	conversation: Conversation;
	/** The message replaced an earlier entry (an edit). */
	edited: boolean;
}

export interface ChatServiceOptions {
	/** Load and listen to OpenChat too. */
	square: boolean;
	/** Send talk messages with E2EE. */
	e2ee: boolean;
	/** Base for relative paths in sendFile/save. */
	cwd: string;
}

export interface ChatSession {
	client: Client;
	base: BaseClient;
}

const LOG_LIMIT = 500;

function shortMid(mid: string): string {
	return mid.length > 12 ? `${mid.slice(0, 9)}…` : mid;
}

export function mediaTypeFor(mime: string): "image" | "video" | "audio" | "gif" | "file" {
	if (mime === "image/gif") return "gif";
	if (mime.startsWith("image/")) return "image";
	if (mime.startsWith("video/")) return "video";
	if (mime.startsWith("audio/")) return "audio";
	return "file";
}

/**
 * LINE data behind the terminal clients: the chat list, display names, per-chat
 * message logs with `#ref` numbers, sending, and the live event stream. The
 * line-mode and full-screen interfaces are both thin views over this.
 */
export class ChatService {
	readonly book = new ConversationBook();
	/** Chat currently on screen: its incoming messages do not count as unread. */
	activeChat?: string;

	readonly #client: Client;
	readonly #base: BaseClient;
	readonly #options: ChatServiceOptions;
	readonly #names = new Map<string, string>();
	readonly #pendingNames = new Map<string, Promise<string>>();
	readonly #byId = new Map<string, ChatEntry>();
	readonly #refs = new RefTable<ChatEntry>(2000, (entry) => {
		if (entry.id && this.#byId.get(entry.id) === entry) this.#byId.delete(entry.id);
	});
	readonly #logs = new Map<string, ChatEntry[]>();
	/** Our own OpenChat member MIDs (one per community). */
	readonly #mySquareMids = new Set<string>();
	#queue: Promise<void> = Promise.resolve();

	constructor(session: ChatSession, options: ChatServiceOptions) {
		this.#client = session.client;
		this.#base = session.base;
		this.#options = options;
	}

	get options(): Readonly<ChatServiceOptions> {
		return this.#options;
	}

	get me(): { mid?: string; displayName?: string; statusMessage?: string } {
		const profile = this.#base.profile;
		return {
			mid: profile?.mid,
			displayName: profile?.displayName,
			statusMessage: profile?.statusMessage,
		};
	}

	// ----------------------------------------------------------------- names

	async nameOf(mid: string): Promise<string> {
		if (mid === this.me.mid || this.#mySquareMids.has(mid)) return "You";
		const cached = this.#names.get(mid);
		if (cached) return cached;
		if (!mid.startsWith("u")) return shortMid(mid);
		let pending = this.#pendingNames.get(mid);
		if (!pending) {
			pending = this.#client
				.getUser(mid)
				.then((user) => sanitize(String(userSummary(user).displayName || "")) || shortMid(mid))
				.catch(() => shortMid(mid))
				.then((name) => {
					this.#names.set(mid, name);
					this.#pendingNames.delete(mid);
					return name;
				});
			this.#pendingNames.set(mid, pending);
		}
		return await pending;
	}

	async conversationFor(mid: string): Promise<Conversation> {
		const known = this.book.get(mid);
		if (known && known.name !== known.mid) return known;
		let name: string | undefined;
		if (mid.startsWith("u")) {
			name = await this.nameOf(mid);
		} else if (mid.startsWith("c") || mid.startsWith("r")) {
			name = await this.#client
				.getChat(mid)
				.then((chat) => sanitize(chat.name || "") || undefined)
				.catch(() => undefined);
		}
		return this.book.upsert({ mid, name });
	}

	/** Load friends, groups and (optionally) OpenChats. Returns warnings. */
	async load(): Promise<string[]> {
		const warnings: string[] = [];
		const [chats, users, squareChats] = await Promise.allSettled([
			this.#client.fetchJoinedChats(),
			this.#client.fetchUsers(),
			this.#options.square ? this.#client.fetchJoinedSquareChats() : Promise.resolve([]),
		]);
		if (users.status === "fulfilled") {
			for (const user of users.value) {
				const name = sanitize(String(userSummary(user).displayName || "")) || shortMid(user.mid);
				this.#names.set(user.mid, name);
				this.book.upsert({ mid: user.mid, name, kind: "user" });
			}
		} else {
			warnings.push(`Could not load friends: ${errorMessage(users.reason)}`);
		}
		if (chats.status === "fulfilled") {
			for (const chat of chats.value) {
				this.book.upsert({
					mid: chat.mid,
					name: sanitize(chat.name || "") || chat.mid,
					kind: "group",
				});
			}
		} else {
			warnings.push(`Could not load groups: ${errorMessage(chats.reason)}`);
		}
		if (squareChats.status === "fulfilled") {
			for (const chat of squareChats.value) {
				this.book.upsert({
					mid: chat.mid,
					name: sanitize(chat.name || "") || chat.mid,
					kind: "square",
					squareMid: chat.raw.squareMid,
				});
			}
		} else {
			warnings.push(`Could not load OpenChats: ${errorMessage(squareChats.reason)}`);
		}
		return warnings;
	}

	// --------------------------------------------------------------- entries

	entry(ref: number): ChatEntry | undefined {
		return this.#refs.get(ref);
	}

	/** A loaded message by its LINE id. */
	entryById(id: string): ChatEntry | undefined {
		return this.#byId.get(id);
	}

	/** Messages seen in a chat this session, oldest first. */
	messages(chatMid: string): readonly ChatEntry[] {
		return this.#logs.get(chatMid) ?? [];
	}

	lastEntry(chatMid: string): ChatEntry | undefined {
		return this.#logs.get(chatMid)?.at(-1);
	}

	#append(entry: ChatEntry): void {
		const log = this.#logs.get(entry.chatMid) ?? [];
		log.push(entry);
		if (log.length > 1 && log.at(-2)!.at > entry.at) log.sort((a, b) => a.at - b.at);
		if (log.length > LOG_LIMIT) log.splice(0, log.length - LOG_LIMIT);
		this.#logs.set(entry.chatMid, log);
	}

	#createEntry(init: Omit<ChatEntry, "ref">): ChatEntry {
		const entry = { ...init, ref: this.#refs.nextRef } as ChatEntry;
		this.#refs.add(entry);
		if (entry.id) this.#byId.set(entry.id, entry);
		return entry;
	}

	#talkChatMid(message: TalkMessage): string {
		const to = message.to.id;
		if (to.startsWith("u")) return message.isMyMessage ? to : message.from.id;
		return to;
	}

	async #talkEntry(
		message: TalkMessage,
		chatMid: string,
		bodyOverride?: string,
	): Promise<Omit<ChatEntry, "ref">> {
		const raw = asRecord(message.raw);
		const mine = message.isMyMessage;
		const contentType = typeof raw.contentType === "string" ? raw.contentType : "NONE";
		return {
			chatMid,
			id: raw.id === undefined ? undefined : String(raw.id),
			at: toEpochMs(raw.createdTime) ?? Date.now(),
			senderMid: message.from.id,
			sender: mine ? "You" : await this.nameOf(message.from.id),
			body:
				bodyOverride ??
				sanitize(
					describeContent(
						raw.contentType,
						message.text,
						raw.contentMetadata as Record<string, string> | undefined,
					),
				),
			contentType,
			mine,
			edited: message.isEdited,
			sticker: stickerRef(raw.contentType, raw.contentMetadata),
			replyToId: replyTarget(raw),
			handle: { kind: "talk", chatMid, message },
		};
	}

	async #squareEntry(
		message: SquareMessage,
		mine: boolean,
		bodyOverride?: string,
	): Promise<Omit<ChatEntry, "ref">> {
		const inner = asRecord(asRecord(message.raw).message);
		const chatMid = message.to.id;
		const from = message.from.id;
		const contentType = typeof inner.contentType === "string" ? inner.contentType : "NONE";
		return {
			chatMid,
			id: inner.id === undefined ? undefined : String(inner.id),
			at: toEpochMs(inner.createdTime) ?? Date.now(),
			senderMid: from,
			sender: mine ? "You" : await this.nameOf(from),
			body:
				bodyOverride ??
				sanitize(
					describeContent(
						inner.contentType,
						message.text,
						inner.contentMetadata as Record<string, string> | undefined,
					),
				),
			contentType,
			mine,
			edited: false,
			sticker: stickerRef(inner.contentType, inner.contentMetadata),
			replyToId: replyTarget(inner),
			handle: { kind: "square", chatMid, message },
		};
	}

	rememberSquareSender(event: unknown): void {
		const payload = asRecord(asRecord(event).payload);
		for (const key of ["notificationMessage", "receiveMessage", "sendMessage"]) {
			const entry = asRecord(payload[key]);
			const inner = asRecord(asRecord(entry.squareMessage).message);
			const from = inner.from;
			const name = entry.senderDisplayName;
			if (typeof from !== "string") continue;
			if (key === "sendMessage") this.#mySquareMids.add(from);
			else if (typeof name === "string" && name) this.#names.set(from, sanitize(name));
		}
	}

	/**
	 * Fetch the last `limit` messages of a chat and make them its log. Messages
	 * that arrived live and are newer than the fetched page are kept.
	 */
	async history(conversation: Conversation, limit: number): Promise<ChatEntry[]> {
		const fetched: Array<Omit<ChatEntry, "ref">> = [];
		if (conversation.kind === "square") {
			const response = await this.#base.square.fetchSquareChatEvents({
				squareChatMid: conversation.mid,
				limit,
			});
			for (const event of response.events) {
				this.rememberSquareSender(event);
			}
			for (const event of response.events) {
				const payload = asRecord(asRecord(event).payload);
				const entry =
					event.type === "SEND_MESSAGE"
						? asRecord(payload.sendMessage)
						: event.type === "RECEIVE_MESSAGE"
							? asRecord(payload.receiveMessage)
							: undefined;
				const squareMessage = entry?.squareMessage;
				if (!squareMessage) continue;
				const message = SquareMessage.fromRawTalk(squareMessage as never, this.#client);
				const mine = event.type === "SEND_MESSAGE" || this.#mySquareMids.has(message.from.id);
				fetched.push(await this.#squareEntry(message, mine));
			}
		} else {
			const messages = await fetchTalkMessages(this.#client, conversation.mid, limit);
			const senders = new Set(
				messages.filter((message) => !message.isMyMessage).map((message) => message.from.id),
			);
			await Promise.all([...senders].map((mid) => this.nameOf(mid)));
			for (const message of messages) {
				fetched.push(await this.#talkEntry(message, conversation.mid));
			}
		}

		fetched.sort((a, b) => a.at - b.at);
		const entries = fetched.slice(-limit).map((init) => {
			const existing = init.id ? this.#byId.get(init.id) : undefined;
			return existing ?? this.#createEntry(init);
		});
		const ids = new Set(entries.map((entry) => entry.id).filter(Boolean));
		const newest = entries.at(-1)?.at ?? 0;
		const live = this.messages(conversation.mid).filter(
			(entry) => !(entry.id && ids.has(entry.id)) && entry.at >= newest,
		);
		this.#logs.set(conversation.mid, [...entries, ...live]);
		if (entries.length)
			this.book.touch(conversation.mid, { at: newest, text: entries.at(-1)!.body });
		return entries;
	}

	// --------------------------------------------------------------- sending

	async sendText(
		chatMid: string,
		text: string,
		relatedMessageId?: string,
	): Promise<ChatEntry | undefined> {
		const conversation = await this.conversationFor(chatMid);
		let init: Omit<ChatEntry, "ref"> | undefined;
		if (conversation.kind === "square") {
			const response = await this.#base.square.sendMessage({
				squareChatMid: chatMid,
				text,
				...(relatedMessageId ? { relatedMessageId } : {}),
			});
			const created = response.createdSquareMessage;
			if (!created?.message) return undefined;
			this.#mySquareMids.add(created.message.from);
			const message = new SquareMessage({ raw: created, client: this.#client });
			init = await this.#squareEntry(message, true, sanitize(text));
		} else {
			const raw = await this.#base.talk.sendMessage({
				to: chatMid,
				text,
				e2ee: this.#options.e2ee,
				...(relatedMessageId ? { relatedMessageId } : {}),
			});
			const message = new TalkMessage({ raw, client: this.#client });
			init = {
				...(await this.#talkEntry(message, chatMid, sanitize(text))),
				mine: true,
				sender: "You",
			};
		}
		if (init.id && this.#byId.has(init.id)) return this.#byId.get(init.id);
		// The echo may not repeat the relation, but this is a reply either way.
		if (relatedMessageId) init.replyToId = relatedMessageId;
		const entry = this.#createEntry(init);
		this.#append(entry);
		this.book.touch(chatMid, { at: entry.at, text: entry.body });
		return entry;
	}

	async sendFile(
		conversation: Conversation,
		path: string,
	): Promise<{ type: string; filename: string }> {
		const file = await readFileAsBlob(path, this.#options.cwd);
		return await this.sendBlob(conversation, file.blob, file.filename);
	}

	/** Send media that is already in memory (uploads from the web frontend). */
	async sendBlob(
		conversation: Conversation,
		blob: Blob,
		filename: string,
	): Promise<{ type: string; filename: string }> {
		const type = mediaTypeFor(blob.type);
		if (conversation.kind === "square") {
			const chat = await this.#client.getSquareChat(conversation.mid);
			if (type === "video") await chat.sendVideo(blob, filename);
			else if (type === "audio") await chat.sendAudio(blob, filename);
			else if (type === "image" || type === "gif") await chat.sendImage(blob, filename);
			else throw new UsageError("OpenChat only accepts images, videos, and audio.");
		} else {
			if (conversation.mid.startsWith("r")) {
				throw new UsageError("Media can only be sent to friends and groups, not rooms.");
			}
			await this.#base.obs.uploadMediaByE2EE({
				data: blob,
				oType: type,
				to: conversation.mid,
				filename,
			});
		}
		return { type, filename };
	}

	async react(entry: ChatEntry, type: MessageReactionType): Promise<void> {
		await entry.handle.message.react(type);
	}

	async unsend(entry: ChatEntry): Promise<void> {
		await entry.handle.message.unsend();
		const log = this.#logs.get(entry.chatMid);
		if (log) {
			const index = log.indexOf(entry);
			if (index >= 0) log.splice(index, 1);
		}
	}

	/** Mark a chat read up to its newest known message. Returns false if none. */
	async markRead(chatMid: string): Promise<boolean> {
		// A read receipt acknowledges someone else's message: LINE answers
		// ILLEGAL_ARGUMENT when it names one of our own (such as a reply just sent).
		const last = this.#logs.get(chatMid)?.findLast((entry) => !entry.mine && entry.id);
		this.book.markRead(chatMid);
		if (!last) return false;
		await last.handle.message.read();
		return true;
	}

	/** Download a media message's content. */
	async media(entry: ChatEntry): Promise<Blob> {
		return await entry.handle.message.getData();
	}

	async save(entry: ChatEntry, path?: string): Promise<{ path: string; size: number }> {
		const data = await this.media(entry);
		const target =
			path ||
			`line-${entry.id ?? entry.ref}.${extensionForMime(data.type || "application/octet-stream")}`;
		return await writeBinaryFile(target, data, this.#options.cwd);
	}

	// --------------------------------------------------------------- events

	#enqueue(task: () => Promise<void>, onError: (error: unknown) => void): void {
		this.#queue = this.#queue.then(task).catch(onError);
	}

	async #receiveTalk(message: TalkMessage, edited: boolean): Promise<IncomingMessage | undefined> {
		const raw = asRecord(message.raw);
		const id = raw.id === undefined ? undefined : String(raw.id);
		const existing = id ? this.#byId.get(id) : undefined;
		const chatMid = this.#talkChatMid(message);
		const conversation = await this.conversationFor(chatMid);
		if (existing) {
			if (!edited) return undefined;
			const update = await this.#talkEntry(message, chatMid);
			existing.body = update.body;
			existing.edited = true;
			existing.handle = update.handle;
			return { entry: existing, conversation, edited: true };
		}
		const entry = this.#createEntry(await this.#talkEntry(message, chatMid));
		if (edited) entry.edited = true;
		this.#append(entry);
		this.book.touch(chatMid, {
			at: entry.at,
			text: entry.body,
			unread: !entry.mine && !edited && this.activeChat !== chatMid,
		});
		return { entry, conversation, edited };
	}

	async #receiveSquare(message: SquareMessage): Promise<IncomingMessage | undefined> {
		const inner = asRecord(asRecord(message.raw).message);
		const id = inner.id === undefined ? undefined : String(inner.id);
		if (id && this.#byId.has(id)) return undefined;
		const conversation = await this.conversationFor(message.to.id);
		const mine = this.#mySquareMids.has(message.from.id);
		const entry = this.#createEntry(await this.#squareEntry(message, mine));
		this.#append(entry);
		this.book.touch(entry.chatMid, {
			at: entry.at,
			text: entry.body,
			unread: !mine && this.activeChat !== entry.chatMid,
		});
		return { entry, conversation, edited: false };
	}

	/**
	 * Start listening. Messages are processed in arrival order and handed to
	 * `onMessage`; the returned function stops listening.
	 */
	start(handlers: {
		onMessage: (incoming: IncomingMessage) => void;
		onCall?: () => void;
		onError?: (error: unknown) => void;
	}): () => Promise<void> {
		const onError = handlers.onError ?? (() => {});
		const deliver = (incoming: IncomingMessage | undefined) => {
			if (incoming) handlers.onMessage(incoming);
		};
		const onMessage = (message: TalkMessage) =>
			this.#enqueue(async () => deliver(await this.#receiveTalk(message, false)), onError);
		const onEdit = (message: TalkMessage) =>
			this.#enqueue(async () => deliver(await this.#receiveTalk(message, true)), onError);
		const onSquareEvent = (event: unknown) => this.rememberSquareSender(event);
		const onSquareMessage = (message: SquareMessage) =>
			this.#enqueue(async () => deliver(await this.#receiveSquare(message)), onError);
		const onCall = () => handlers.onCall?.();

		const controller = new AbortController();
		this.#client.on("message", onMessage);
		this.#client.on("message:edit", onEdit);
		this.#client.on("square:event", onSquareEvent);
		this.#client.on("square:message", onSquareMessage);
		this.#client.on("call:incoming", onCall);
		this.#client.listen({ talk: true, square: this.#options.square, signal: controller.signal });

		return async () => {
			controller.abort();
			// Give the polling/push loops a moment to observe the abort.
			await new Promise((resolve) => setTimeout(resolve, 100));
			this.#client.off("message", onMessage);
			this.#client.off("message:edit", onEdit);
			this.#client.off("square:event", onSquareEvent);
			this.#client.off("square:message", onSquareMessage);
			this.#client.off("call:incoming", onCall);
		};
	}

	/** Wait until queued incoming messages have been delivered. */
	async idle(): Promise<void> {
		await this.#queue;
	}
}
