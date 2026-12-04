/** Kind of conversation, derived from the LINE MID prefix. */
export type ConversationKind = "user" | "group" | "square";

export interface Conversation {
	mid: string;
	name: string;
	kind: ConversationKind;
	/** Messages received while the conversation was not open. */
	unread: number;
	/** Epoch milliseconds of the last message seen in this session (0 = none). */
	lastActivity: number;
	lastText?: string;
	/** OpenChat community MID for `square` conversations. */
	squareMid?: string;
}

export interface ConversationInput {
	mid: string;
	name?: string;
	kind?: ConversationKind;
	squareMid?: string;
}

export type ResolveResult =
	| { conversation: Conversation }
	| { error: string; candidates?: Conversation[] };

/**
 * u... is a user (1:1), c.../r... a group/room, m... an OpenChat chat.
 * Returns undefined for MIDs that cannot be chatted with directly.
 */
export function conversationKindOf(mid: string): ConversationKind | undefined {
	switch (mid[0]) {
		case "u":
			return "user";
		case "c":
		case "r":
			return "group";
		case "m":
			return "square";
		default:
			return undefined;
	}
}

/**
 * In-memory list of chats the interactive client knows about, with unread
 * counters and the numbering used by `/list` and `/open <n>`.
 */
export class ConversationBook {
	readonly #byMid = new Map<string, Conversation>();
	/** MIDs in the order of the last `list()` call; `/open 3` indexes this. */
	#listing: string[] = [];

	get size(): number {
		return this.#byMid.size;
	}

	get(mid: string): Conversation | undefined {
		return this.#byMid.get(mid);
	}

	/** Add a conversation or update its name; activity and unread state are kept. */
	upsert(input: ConversationInput): Conversation {
		const existing = this.#byMid.get(input.mid);
		if (existing) {
			if (input.name) existing.name = input.name;
			if (input.kind) existing.kind = input.kind;
			if (input.squareMid) existing.squareMid = input.squareMid;
			return existing;
		}
		const kind = input.kind ?? conversationKindOf(input.mid) ?? "user";
		const conversation: Conversation = {
			mid: input.mid,
			name: input.name || input.mid,
			kind,
			unread: 0,
			lastActivity: 0,
			...(input.squareMid ? { squareMid: input.squareMid } : {}),
		};
		this.#byMid.set(input.mid, conversation);
		return conversation;
	}

	/** Record a message in a conversation, creating a placeholder if needed. */
	touch(
		mid: string,
		update: { at?: number; text?: string; unread?: boolean; name?: string } = {},
	): Conversation {
		const conversation = this.upsert({ mid, name: update.name });
		const at = update.at ?? Date.now();
		if (at >= conversation.lastActivity) {
			conversation.lastActivity = at;
			if (update.text !== undefined) conversation.lastText = update.text;
		}
		if (update.unread) conversation.unread += 1;
		return conversation;
	}

	markRead(mid: string): void {
		const conversation = this.#byMid.get(mid);
		if (conversation) conversation.unread = 0;
	}

	totalUnread(): number {
		let total = 0;
		for (const conversation of this.#byMid.values()) total += conversation.unread;
		return total;
	}

	/** Most recently active conversation that has unread messages. */
	nextUnread(): Conversation | undefined {
		let best: Conversation | undefined;
		for (const conversation of this.#byMid.values()) {
			if (!conversation.unread) continue;
			if (!best || conversation.lastActivity > best.lastActivity) best = conversation;
		}
		return best;
	}

	/**
	 * Conversations sorted by recent activity, then unread, then name. The
	 * result becomes the numbering for `resolve("<n>")`.
	 */
	list(filter?: string, kinds?: readonly ConversationKind[]): Conversation[] {
		const needle = filter?.trim().toLowerCase();
		const rows = [...this.#byMid.values()]
			.filter((conversation) => !kinds || kinds.includes(conversation.kind))
			.filter(
				(conversation) =>
					!needle ||
					conversation.name.toLowerCase().includes(needle) ||
					conversation.mid.toLowerCase() === needle,
			)
			.sort(
				(a, b) =>
					b.lastActivity - a.lastActivity ||
					b.unread - a.unread ||
					a.name.localeCompare(b.name) ||
					a.mid.localeCompare(b.mid),
			);
		this.#listing = rows.map((conversation) => conversation.mid);
		return rows;
	}

	/** 1-based position of a conversation in the last listing, if present. */
	indexOf(mid: string): number | undefined {
		const index = this.#listing.indexOf(mid);
		return index < 0 ? undefined : index + 1;
	}

	/**
	 * Find a conversation by list number, exact MID, exact name, or a unique
	 * name substring (all case-insensitive).
	 */
	resolve(query: string): ResolveResult {
		const value = query.trim();
		if (!value) return { error: "Specify a chat number, MID, or name." };

		if (/^\d+$/.test(value)) {
			const index = Number(value);
			const mid = this.#listing[index - 1];
			const conversation = mid ? this.#byMid.get(mid) : undefined;
			if (conversation) return { conversation };
			if (!this.#listing.length) {
				return { error: `No chat #${value}. Run /list first.` };
			}
			return { error: `No chat #${value}. The last list had ${this.#listing.length} chat(s).` };
		}

		const byMid = this.#byMid.get(value);
		if (byMid) return { conversation: byMid };
		if (conversationKindOf(value) && /^[a-z][0-9a-f]{32}$/i.test(value)) {
			// A well-formed MID we have not seen yet (e.g. a non-friend user).
			return { conversation: this.upsert({ mid: value }) };
		}

		const lower = value.toLowerCase();
		const all = [...this.#byMid.values()];
		const exact = all.filter((conversation) => conversation.name.toLowerCase() === lower);
		if (exact.length === 1) return { conversation: exact[0]! };
		const partial = exact.length
			? exact
			: all.filter((conversation) => conversation.name.toLowerCase().includes(lower));
		if (partial.length === 1) return { conversation: partial[0]! };
		if (!partial.length) return { error: `No chat matches "${value}".` };
		return {
			error: `"${value}" matches ${partial.length} chats; be more specific or use a number.`,
			candidates: partial
				.slice()
				.sort((a, b) => a.name.localeCompare(b.name))
				.slice(0, 10),
		};
	}
}
