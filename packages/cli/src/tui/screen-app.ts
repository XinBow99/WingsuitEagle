import { emitKeypressEvents } from "node:readline";
import type { MessageReactionType } from "@evex-dev/linejs-types";
import { errorMessage } from "../errors.ts";
import { resolveReaction } from "../commands/shared.ts";
import type { Conversation } from "./conversations.ts";
import type { TuiIo } from "./line-app.ts";
import {
	COLOR_THEME,
	type FlashModel,
	type KindFilter,
	MONO_THEME,
	type ScreenModel,
	renderScreen,
} from "./render.ts";
import type { ChatEntry, ChatService } from "./service.ts";
import { sanitize, truncateWidth } from "./text.ts";

export interface ScreenAppOptions {
	historySize: number;
	open?: string;
	color: boolean;
	signal: AbortSignal;
	profile: string;
	device: string;
	version: string;
}

export interface Key {
	name?: string;
	ctrl?: boolean;
	meta?: boolean;
	shift?: boolean;
	sequence?: string;
}

type Mode = "normal" | "insert" | "command" | "filter" | "react" | "confirm";

const REACTIONS = ["NICE", "LOVE", "FUN", "AMAZING", "SAD", "OMG"] as const;

/** `:` commands with their aliases (first name is the canonical one). */
const COMMANDS: ReadonlyArray<readonly string[]> = [
	["chats", "chat", "all", "c", "a"],
	["friends", "friend", "users", "f", "u"],
	["groups", "group", "g"],
	["openchat", "openchats", "oc", "square", "sq"],
	["open", "o"],
	["file", "send-file"],
	["save", "download"],
	["react"],
	["read"],
	["reload", "refresh"],
	["help", "?", "h"],
	["quit", "q", "q!", "exit"],
];

const KIND_BY_COMMAND: Record<string, KindFilter> = {
	chats: "all",
	friends: "user",
	groups: "group",
	openchat: "square",
};

const HELP: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
	[
		"General",
		[
			[":", "Command mode"],
			["?", "Toggle help"],
			["esc", "Back / cancel"],
			["ctrl-r", "Reload"],
			["ctrl-c", "Quit (also :q)"],
		],
	],
	[
		"Chats",
		[
			["j/k ↑/↓", "Move"],
			["g/G", "Top / bottom"],
			["enter", "Open chat"],
			["/", "Filter by name"],
			["0-3", "All/friends/groups/oc"],
		],
	],
	[
		"Chat",
		[
			["i/enter", "Write a message"],
			["j/k ↑/↓", "Select message"],
			["r", "Reply to selected"],
			["e", "React to selected"],
			["d", "Download media"],
			["u", "Unsend (yours)"],
			["m", "Mark as read"],
			["f", "Send a file"],
		],
	],
	[
		"Writing",
		[
			["enter", "Send"],
			["esc", "Stop writing"],
			["←/→", "Move cursor"],
			["ctrl-u", "Clear"],
			["ctrl-w", "Delete word"],
		],
	],
];

function canonicalCommand(name: string): string | undefined {
	const lower = name.toLowerCase();
	return COMMANDS.find((aliases) => aliases.includes(lower))?.[0];
}

/** First command name that completes `text`, for the k9s-style ghost hint. */
export function suggestCommand(text: string): string | undefined {
	const lower = text.toLowerCase();
	if (!lower || /\s/.test(lower)) return undefined;
	for (const aliases of COMMANDS) {
		const hit = aliases.find((alias) => alias.startsWith(lower) && alias.length > 1);
		if (hit) return hit;
	}
	return undefined;
}

function isPrintable(text: string | undefined, key: Key): text is string {
	if (!text || key.ctrl || key.meta) return false;
	// oxlint-disable-next-line no-control-regex
	return !/[\u0000-\u001f\u007f]/.test(text);
}

/**
 * k9s-style full-screen client: header with account info and key hints, a
 * navigable chats table, a chat view with a composer, `:` commands, `/`
 * filter, and breadcrumbs. Drawn on the alternate screen; the terminal is
 * restored on exit.
 */
export class ScreenApp {
	readonly #service: ChatService;
	readonly #options: ScreenAppOptions;
	readonly #io: TuiIo;

	#mode: Mode = "normal";
	#view: "chats" | "chat" = "chats";
	#help = false;
	#kind: KindFilter = "all";
	#filter = "";
	#rows: Conversation[] = [];
	#selected = 0;
	#chatsOffset = 0;
	#tableRows = 10;

	#conversation?: Conversation;
	#entrySelected?: number;
	#chatTop = 0;
	#loading = false;
	#composer = { text: "", cursor: 0 };
	#replyTo?: ChatEntry;

	#prompt = "";
	#confirm?: { message: string; action: () => Promise<void> };
	#flash?: FlashModel & { until: number };
	#flashTimer?: NodeJS.Timeout;
	#pasting = false;

	#renderScheduled = false;
	#closed = false;
	#quit!: () => void;

	constructor(service: ChatService, options: ScreenAppOptions, io: TuiIo) {
		this.#service = service;
		this.#options = options;
		this.#io = io;
	}

	// ------------------------------------------------------------- terminal

	get #size(): { width: number; height: number } {
		const out = this.#io.output as NodeJS.WritableStream & { columns?: number; rows?: number };
		return { width: out.columns || 100, height: out.rows || 30 };
	}

	#write(text: string): void {
		if (!this.#closed) this.#io.output.write(text);
	}

	#enterScreen(): void {
		// Alternate screen, hidden cursor, bracketed paste.
		this.#io.output.write("\u001b[?1049h\u001b[?25l\u001b[?2004h\u001b[H\u001b[2J");
	}

	#leaveScreen(): void {
		this.#io.output.write("\u001b[?2004l\u001b[0m\u001b[?25h\u001b[?1049l");
	}

	#scheduleRender(): void {
		if (this.#renderScheduled || this.#closed) return;
		this.#renderScheduled = true;
		setImmediate(() => {
			this.#renderScheduled = false;
			this.render();
		});
	}

	// ---------------------------------------------------------------- model

	/**
	 * Rebuild the table rows. By default the selected chat stays selected when
	 * it moves (new messages re-sort the list); after a filter or category
	 * change `keepSelection` is false and the first row is selected.
	 */
	#refreshRows(keepSelection = true): void {
		const kinds = this.#kind === "all" ? undefined : [this.#kind];
		const current = keepSelection ? this.#rows[this.#selected]?.mid : undefined;
		if (!keepSelection) this.#selected = 0;
		// While typing after `/`, filter live like k9s.
		const filter = this.#mode === "filter" ? this.#prompt.trim() : this.#filter;
		this.#rows = this.#service.book.list(filter || undefined, kinds);
		if (current) {
			const index = this.#rows.findIndex((row) => row.mid === current);
			if (index >= 0) this.#selected = index;
		}
		this.#selected = Math.max(0, Math.min(this.#selected, this.#rows.length - 1));
	}

	#resetRows(): void {
		this.#refreshRows(false);
	}

	#hints(): Array<readonly [string, string]> {
		if (this.#mode === "insert") {
			return [
				["enter", "Send"],
				["esc", "Stop writing"],
				["ctrl-u", "Clear"],
				["ctrl-w", "Delete word"],
				["←/→", "Cursor"],
			];
		}
		if (this.#view === "chat") {
			return [
				["i", "Write"],
				["r", "Reply"],
				["e", "React"],
				["d", "Download"],
				["u", "Unsend"],
				["m", "Mark read"],
				["f", "Send file"],
				["j/k", "Select"],
				["esc", "Back"],
				["?", "Help"],
			];
		}
		return [
			["enter", "Open"],
			["/", "Filter"],
			[":", "Command"],
			["0", "All"],
			["1", "Friends"],
			["2", "Groups"],
			["3", "OpenChat"],
			["ctrl-r", "Reload"],
			["?", "Help"],
			["ctrl-c", "Quit"],
		];
	}

	#model(): ScreenModel {
		const { width, height } = this.#size;
		const me = this.#service.me;
		const crumbs = ["chats"];
		if (this.#view === "chat" && this.#conversation)
			crumbs.push(truncateWidth(this.#conversation.name, 24));
		if (this.#mode === "insert") crumbs.push("write");
		if (this.#help) crumbs.push("help");
		let banner: string | undefined;
		if (this.#mode === "react") {
			banner = `React: ${REACTIONS.map((name, index) => `${index + 1} ${name}`).join("  ")}  (esc cancels)`;
		} else if (this.#mode === "confirm" && this.#confirm) {
			banner = `${this.#confirm.message} [y/N]`;
		}
		const flash = this.#flash && this.#flash.until > Date.now() ? this.#flash : undefined;
		return {
			width,
			height,
			theme: this.#options.color ? COLOR_THEME : MONO_THEME,
			header: {
				account: me.displayName || "(unknown)",
				mid: me.mid ?? "",
				profile: this.#options.profile,
				device: this.#options.device,
				unread: this.#service.book.totalUnread(),
				chats: this.#service.book.size,
				version: this.#options.version,
			},
			hints: this.#hints(),
			...(this.#mode === "command" || this.#mode === "filter"
				? {
						prompt: {
							kind: this.#mode,
							text: this.#prompt,
							suggestion: this.#mode === "command" ? suggestCommand(this.#prompt) : undefined,
						},
					}
				: {}),
			view: this.#view,
			chats: {
				rows: this.#rows,
				selected: this.#selected,
				offset: this.#chatsOffset,
				kind: this.#kind,
				filter: this.#mode === "filter" ? this.#prompt : this.#filter,
			},
			...(this.#view === "chat" && this.#conversation
				? {
						chat: {
							conversation: this.#conversation,
							entries: this.#service.messages(this.#conversation.mid),
							selected: this.#entrySelected,
							top: this.#chatTop,
							loading: this.#loading,
							composer: {
								text: this.#composer.text,
								cursor: this.#composer.cursor,
								active: this.#mode === "insert",
								replyTo: this.#replyTo,
							},
						},
					}
				: {}),
			...(this.#help ? { help: HELP } : {}),
			crumbs,
			...(flash ? { flash: { text: flash.text, level: flash.level } } : {}),
			...(banner ? { banner } : {}),
		};
	}

	/** Draw the whole frame. Public for tests. */
	render(): string[] {
		if (this.#view === "chats" || this.#help) this.#refreshRows();
		const result = renderScreen(this.#model());
		this.#chatsOffset = result.chatsOffset;
		this.#chatTop = result.chatTop;
		this.#tableRows = result.tableRows;
		let frame = "";
		result.lines.forEach((line, index) => {
			frame += `\u001b[${index + 1};1H${line}`;
		});
		this.#write(frame);
		return result.lines;
	}

	#setFlash(text: string, level: FlashModel["level"] = "info", ms = 5000): void {
		this.#flash = { text: sanitize(text), level, until: Date.now() + ms };
		if (this.#flashTimer) clearTimeout(this.#flashTimer);
		this.#flashTimer = setTimeout(() => this.#scheduleRender(), ms + 50);
		this.#flashTimer.unref?.();
		this.#scheduleRender();
	}

	/** Run an async action, reporting failures in the flash line. */
	#run(task: () => Promise<void>): void {
		task()
			.catch((error: unknown) => this.#setFlash(errorMessage(error), "error", 8000))
			.finally(() => this.#scheduleRender());
	}

	// --------------------------------------------------------------- actions

	async #openConversation(conversation: Conversation): Promise<void> {
		const resolved = await this.#service.conversationFor(conversation.mid);
		this.#conversation = resolved;
		this.#service.activeChat = resolved.mid;
		this.#service.book.markRead(resolved.mid);
		this.#view = "chat";
		this.#mode = "normal";
		this.#help = false;
		this.#entrySelected = undefined;
		this.#chatTop = 0;
		this.#replyTo = undefined;
		this.#loading = true;
		this.#scheduleRender();
		try {
			await this.#service.history(resolved, this.#options.historySize);
		} finally {
			this.#loading = false;
		}
	}

	#back(): void {
		this.#view = "chats";
		this.#mode = "normal";
		this.#conversation = undefined;
		this.#service.activeChat = undefined;
		this.#entrySelected = undefined;
		this.#replyTo = undefined;
	}

	#selectedEntry(): ChatEntry | undefined {
		if (!this.#conversation || this.#entrySelected === undefined) return undefined;
		return this.#service.messages(this.#conversation.mid)[this.#entrySelected];
	}

	#requireEntry(): ChatEntry | undefined {
		const entry = this.#selectedEntry();
		if (!entry) this.#setFlash("Select a message first (j/k or ↑/↓).", "warn");
		return entry;
	}

	#send(): void {
		const conversation = this.#conversation;
		const text = this.#composer.text;
		if (!conversation || !text.trim()) return;
		const replyTo = this.#replyTo;
		this.#composer = { text: "", cursor: 0 };
		this.#replyTo = undefined;
		this.#entrySelected = undefined;
		this.#run(async () => {
			await this.#service.sendText(conversation.mid, text, replyTo?.id);
		});
	}

	#react(type: MessageReactionType): void {
		const entry = this.#selectedEntry();
		if (!entry) return;
		this.#run(async () => {
			await this.#service.react(entry, type);
			this.#setFlash(`Reacted ${String(type)} to #${entry.ref}.`);
		});
	}

	#save(path?: string): void {
		const entry = this.#requireEntry();
		if (!entry) return;
		this.#run(async () => {
			const saved = await this.#service.save(entry, path);
			this.#setFlash(`Saved ${saved.size} bytes to ${saved.path}`);
		});
	}

	#reload(): void {
		this.#run(async () => {
			const warnings = await this.#service.load();
			if (this.#view === "chat" && this.#conversation) {
				await this.#service.history(this.#conversation, this.#options.historySize);
			}
			this.#setFlash(
				warnings[0] ?? `Reloaded ${this.#service.book.size} chats.`,
				warnings.length ? "warn" : "info",
			);
		});
	}

	#executeCommand(input: string): void {
		const trimmed = input.trim();
		if (!trimmed) return;
		const [word = "", ...restWords] = trimmed.split(/\s+/);
		const rest = trimmed.slice(word.length).trim();
		const command = canonicalCommand(word);
		switch (command) {
			case "chats":
			case "friends":
			case "groups":
			case "openchat": {
				const kind = KIND_BY_COMMAND[command]!;
				if (kind === "square" && !this.#service.options.square) {
					this.#setFlash("OpenChat is off. Start with `line tui --square`.", "warn");
				}
				this.#back();
				this.#kind = kind;
				this.#filter = rest;
				this.#resetRows();
				return;
			}
			case "open": {
				const result = this.#service.book.resolve(rest);
				if ("error" in result) {
					this.#setFlash(result.error, "warn");
					return;
				}
				const conversation = result.conversation;
				this.#run(() => this.#openConversation(conversation));
				return;
			}
			case "file": {
				const conversation = this.#conversation;
				if (!conversation) {
					this.#setFlash("Open a chat first.", "warn");
					return;
				}
				if (!rest) {
					this.#setFlash("Usage: :file <path>", "warn");
					return;
				}
				const path = rest.replace(/^(["'])([\s\S]*)\1$/, "$2");
				this.#setFlash(`Uploading ${path}…`);
				this.#run(async () => {
					const sent = await this.#service.sendFile(conversation, path);
					this.#setFlash(`Sent ${sent.type}: ${sent.filename}`);
				});
				return;
			}
			case "save":
				this.#save(rest || undefined);
				return;
			case "react": {
				const entry = this.#requireEntry();
				if (!entry) return;
				try {
					this.#react(resolveReaction(restWords[0] ?? "NICE"));
				} catch (error) {
					this.#setFlash(errorMessage(error), "error");
				}
				return;
			}
			case "read": {
				const conversation = this.#conversation;
				if (!conversation) return;
				this.#run(async () => {
					const marked = await this.#service.markRead(conversation.mid);
					this.#setFlash(marked ? "Marked as read." : "Nothing to mark as read.");
				});
				return;
			}
			case "reload":
				this.#reload();
				return;
			case "help":
				this.#help = true;
				return;
			case "quit":
				this.#quit();
				return;
			default:
				this.#setFlash(`Unknown command: ${word}`, "error");
		}
	}

	// ------------------------------------------------------------------ keys

	#onPromptKey(text: string | undefined, key: Key): void {
		if (key.name === "escape") {
			if (this.#mode === "filter") this.#filter = "";
			this.#mode = "normal";
			this.#prompt = "";
			return;
		}
		if (key.name === "return" || key.name === "enter") {
			const value = this.#prompt;
			const wasCommand = this.#mode === "command";
			this.#mode = "normal";
			this.#prompt = "";
			if (wasCommand) this.#executeCommand(value);
			else {
				this.#filter = value.trim();
				this.#resetRows();
			}
			return;
		}
		if (key.name === "tab" && this.#mode === "command") {
			const suggestion = suggestCommand(this.#prompt);
			if (suggestion) this.#prompt = `${suggestion} `;
			return;
		}
		if (key.name === "backspace") {
			if (!this.#prompt) {
				this.#mode = "normal";
				return;
			}
			this.#prompt = [...this.#prompt].slice(0, -1).join("");
			return;
		}
		if (key.ctrl && key.name === "u") {
			this.#prompt = "";
			return;
		}
		if (isPrintable(text, key)) {
			this.#prompt += text;
			if (this.#mode === "filter") this.#resetRows();
		}
	}

	#onComposerKey(text: string | undefined, key: Key): void {
		const chars = [...this.#composer.text];
		const cursor = this.#composer.cursor;
		const set = (next: string[], position: number) => {
			this.#composer = {
				text: next.join(""),
				cursor: Math.max(0, Math.min(position, next.length)),
			};
		};
		if (key.name === "escape") {
			this.#mode = "normal";
			return;
		}
		if ((key.name === "return" || key.name === "enter") && !key.meta) {
			if (this.#pasting) {
				set([...chars.slice(0, cursor), "\n", ...chars.slice(cursor)], cursor + 1);
				return;
			}
			this.#send();
			return;
		}
		if (key.name === "backspace") {
			if (cursor > 0) set([...chars.slice(0, cursor - 1), ...chars.slice(cursor)], cursor - 1);
			return;
		}
		if (key.name === "delete") {
			set([...chars.slice(0, cursor), ...chars.slice(cursor + 1)], cursor);
			return;
		}
		if (key.name === "left" || (key.ctrl && key.name === "b")) return set(chars, cursor - 1);
		if (key.name === "right" || (key.ctrl && key.name === "f")) return set(chars, cursor + 1);
		if (key.name === "home" || (key.ctrl && key.name === "a")) return set(chars, 0);
		if (key.name === "end" || (key.ctrl && key.name === "e")) return set(chars, chars.length);
		if (key.ctrl && key.name === "u") return set([], 0);
		if (key.ctrl && key.name === "w") {
			let start = cursor;
			while (start > 0 && chars[start - 1] === " ") start -= 1;
			while (start > 0 && chars[start - 1] !== " ") start -= 1;
			set([...chars.slice(0, start), ...chars.slice(cursor)], start);
			return;
		}
		if (isPrintable(text, key)) {
			const insert = [...text];
			set([...chars.slice(0, cursor), ...insert, ...chars.slice(cursor)], cursor + insert.length);
		}
	}

	#moveEntry(delta: number | "top" | "bottom"): void {
		if (!this.#conversation) return;
		const count = this.#service.messages(this.#conversation.mid).length;
		if (!count) return;
		if (delta === "bottom") {
			this.#entrySelected = undefined;
			return;
		}
		if (delta === "top") {
			this.#entrySelected = 0;
			return;
		}
		const current = this.#entrySelected ?? count;
		const next = current + delta;
		this.#entrySelected = next >= count ? undefined : Math.max(0, next);
	}

	#onChatKey(text: string | undefined, key: Key): void {
		const name = key.name;
		if (name === "escape" || name === "h" || name === "left" || name === "q") {
			if (this.#replyTo) {
				this.#replyTo = undefined;
				return;
			}
			if (name === "escape" && this.#entrySelected !== undefined) {
				this.#entrySelected = undefined;
				return;
			}
			this.#back();
			return;
		}
		if (name === "i" || name === "a" || name === "return" || name === "enter") {
			this.#mode = "insert";
			return;
		}
		if (name === "j" || name === "down") return this.#moveEntry(1);
		if (name === "k" || name === "up") return this.#moveEntry(-1);
		if (name === "pagedown" || (key.ctrl && name === "d")) return this.#moveEntry(5);
		if (name === "pageup" || (key.ctrl && name === "u")) return this.#moveEntry(-5);
		if (text === "G" || name === "end") return this.#moveEntry("bottom");
		if (text === "g" || name === "home") return this.#moveEntry("top");
		if (key.ctrl || key.meta) return;
		if (name === "r") {
			const entry = this.#selectedEntry() ?? this.#lastIncoming();
			if (!entry) {
				this.#setFlash("Nothing to reply to.", "warn");
				return;
			}
			this.#replyTo = entry;
			this.#mode = "insert";
			return;
		}
		if (name === "e") {
			if (this.#requireEntry()) this.#mode = "react";
			return;
		}
		if (name === "d") return this.#save();
		if (name === "u") {
			const entry = this.#requireEntry();
			if (!entry) return;
			if (!entry.mine) {
				this.#setFlash("You can only unsend your own messages.", "warn");
				return;
			}
			this.#confirm = {
				message: `Unsend #${entry.ref} "${truncateWidth(entry.body, 30)}"?`,
				action: async () => {
					await this.#service.unsend(entry);
					this.#entrySelected = undefined;
					this.#setFlash(`Unsent #${entry.ref}.`);
				},
			};
			this.#mode = "confirm";
			return;
		}
		if (name === "m") return this.#executeCommand("read");
		if (name === "f") {
			this.#mode = "command";
			this.#prompt = "file ";
		}
	}

	#lastIncoming(): ChatEntry | undefined {
		if (!this.#conversation) return undefined;
		const entries = this.#service.messages(this.#conversation.mid);
		for (let i = entries.length - 1; i >= 0; i--) if (!entries[i]!.mine) return entries[i];
		return undefined;
	}

	#onChatsKey(text: string | undefined, key: Key): void {
		this.#refreshRows();
		const name = key.name;
		const last = Math.max(0, this.#rows.length - 1);
		if (name === "j" || name === "down") this.#selected = Math.min(last, this.#selected + 1);
		else if (name === "k" || name === "up") this.#selected = Math.max(0, this.#selected - 1);
		else if (name === "pagedown" || (key.ctrl && (name === "f" || name === "d")))
			this.#selected = Math.min(last, this.#selected + this.#tableRows);
		else if (name === "pageup" || (key.ctrl && (name === "b" || name === "u")))
			this.#selected = Math.max(0, this.#selected - this.#tableRows);
		else if (text === "G" || name === "end") this.#selected = last;
		else if (text === "g" || name === "home") this.#selected = 0;
		else if (
			name === "return" ||
			name === "enter" ||
			name === "l" ||
			name === "right" ||
			name === "o"
		) {
			const conversation = this.#rows[this.#selected];
			if (conversation) this.#run(() => this.#openConversation(conversation));
		} else if (name === "escape") {
			this.#filter = "";
		} else if (text && /^[0-3]$/.test(text)) {
			this.#kind = (["all", "user", "group", "square"] as const)[Number(text)]!;
			if (this.#kind === "square" && !this.#service.options.square) {
				this.#setFlash("OpenChat is off. Start with `line tui --square`.", "warn");
			}
			this.#resetRows();
		}
	}

	/** Handle one keypress. Public for tests. */
	handleKey(text: string | undefined, key: Key = {}): void {
		if (key.name === "paste-start") {
			this.#pasting = true;
			return;
		}
		if (key.name === "paste-end") {
			this.#pasting = false;
			return;
		}
		if (key.ctrl && key.name === "c") {
			this.#quit();
			return;
		}
		if (this.#mode === "command" || this.#mode === "filter") {
			this.#onPromptKey(text, key);
		} else if (this.#mode === "insert") {
			this.#onComposerKey(text, key);
		} else if (this.#mode === "react") {
			this.#mode = "normal";
			if (text && /^[1-6]$/.test(text)) this.#react(REACTIONS[Number(text) - 1]!);
		} else if (this.#mode === "confirm") {
			const confirm = this.#confirm;
			this.#mode = "normal";
			this.#confirm = undefined;
			if (confirm && (text === "y" || text === "Y")) this.#run(confirm.action);
		} else if (this.#help) {
			if (key.name === "escape" || text === "?" || text === "q") this.#help = false;
		} else if (text === ":") {
			this.#mode = "command";
			this.#prompt = "";
		} else if (text === "?") {
			this.#help = true;
		} else if (key.ctrl && key.name === "r") {
			this.#reload();
		} else if (text === "/" && this.#view === "chats") {
			this.#mode = "filter";
			this.#prompt = this.#filter;
		} else if (this.#view === "chat") {
			this.#onChatKey(text, key);
		} else {
			this.#onChatsKey(text, key);
		}
		this.#scheduleRender();
	}

	// ------------------------------------------------------------- lifecycle

	async run(): Promise<void> {
		const input = this.#io.input as NodeJS.ReadStream;
		const output = this.#io.output as NodeJS.WriteStream;
		const signal = this.#options.signal;
		const done = new Promise<void>((resolve) => {
			this.#quit = resolve;
			signal.addEventListener("abort", () => resolve(), { once: true });
		});

		const restore = () => {
			if (this.#closed) return;
			this.#closed = true;
			this.#leaveScreen();
		};
		process.once("exit", restore);

		emitKeypressEvents(input);
		const rawCapable = typeof input.setRawMode === "function";
		if (rawCapable) input.setRawMode(true);
		const onKeypress = (text: string | undefined, key: Key | undefined) => {
			try {
				this.handleKey(text, key ?? {});
			} catch (error) {
				this.#setFlash(errorMessage(error), "error");
			}
		};
		input.on("keypress", onKeypress);
		input.resume();
		const onResize = () => this.#scheduleRender();
		output.on?.("resize", onResize);

		let stop: (() => Promise<void>) | undefined;
		this.#enterScreen();
		try {
			this.#setFlash("Loading chats…", "info", 60_000);
			this.render();
			const warnings = await this.#service.load();
			this.#flash = undefined;
			if (warnings.length) this.#setFlash(warnings.join(" · "), "warn", 10_000);
			else
				this.#setFlash(`Welcome ${this.#service.me.displayName ?? ""}! Press ? for help.`.trim());

			stop = this.#service.start({
				onMessage: ({ entry, conversation, edited }) => {
					const open = this.#view === "chat" && this.#conversation?.mid === entry.chatMid;
					if (!open && !entry.mine && !edited) {
						this.#setFlash(`[${conversation.name}] ${entry.sender}: ${entry.body}`, "info", 8000);
					}
					this.#scheduleRender();
				},
				onCall: () =>
					this.#setFlash("Incoming call (answer it on another device).", "warn", 15_000),
				onError: (error) => this.#setFlash(errorMessage(error), "error"),
			});

			if (this.#options.open) this.#executeCommand(`open ${this.#options.open}`);
			this.render();
			await done;
		} finally {
			input.off("keypress", onKeypress);
			output.off?.("resize", onResize);
			if (rawCapable) input.setRawMode(false);
			input.pause();
			if (this.#flashTimer) clearTimeout(this.#flashTimer);
			restore();
			process.off("exit", restore);
			await stop?.();
		}
	}
}
