import { clearLine, createInterface, cursorTo, type Interface } from "node:readline";
import { errorMessage } from "../errors.ts";
import { resolveReaction } from "../commands/shared.ts";
import type { Conversation } from "./conversations.ts";
import { type Styler, formatChatLine, truncate } from "./format.ts";
import { SLASH_COMMANDS, parseInput, parseRef, restAfterFirst } from "./input.ts";
import type { ChatEntry, ChatService } from "./service.ts";

/** Streams a terminal client reads from and draws on; injectable for tests. */
export interface TuiIo {
	input: NodeJS.ReadableStream;
	output: NodeJS.WritableStream;
	/** The input and output are a TTY (raw keys, redrawn prompt/screen). */
	terminal: boolean;
}

export interface LineAppOptions {
	historySize: number;
	open?: string;
	style: Styler;
	signal: AbortSignal;
}

const LIST_LIMIT = 50;

export const KIND_LABEL: Record<Conversation["kind"], string> = {
	user: "friend",
	group: "group",
	square: "openchat",
};

function unquote(value: string): string {
	const trimmed = value.trim();
	const match = /^(["'])([\s\S]*)\1$/.exec(trimmed);
	return match ? match[2]! : trimmed;
}

/**
 * Line-oriented client: a readline prompt for messages and slash commands,
 * with incoming messages printed above it. Used when stdin is not a TTY
 * (scripts, pipes) or with `line tui --plain`.
 */
export class LineApp {
	readonly #service: ChatService;
	readonly #options: LineAppOptions;
	readonly #style: Styler;
	readonly #io: TuiIo;
	readonly #printed = new Set<number>();

	#current?: Conversation;
	#rl?: Interface;
	#busy = false;
	#closed = false;
	#queue: Promise<void> = Promise.resolve();

	constructor(service: ChatService, options: LineAppOptions, io: TuiIo) {
		this.#service = service;
		this.#options = options;
		this.#style = options.style;
		this.#io = io;
	}

	// ---------------------------------------------------------------- output

	#promptText(): string {
		const unread = this.#service.book.totalUnread();
		const name = this.#current ? truncate(this.#current.name, 24) : "line";
		const badge = unread ? this.#style("yellow", ` [${unread}]`) : "";
		return `${this.#style("cyan", name)}${badge}> `;
	}

	#showPrompt(): void {
		if (!this.#rl || !this.#io.terminal || this.#closed) return;
		this.#rl.setPrompt(this.#promptText());
		this.#rl.prompt(true);
	}

	/** Print above the prompt, then redraw the prompt and any half-typed input. */
	#print(text = ""): void {
		const out = this.#io.output;
		if (this.#rl && this.#io.terminal && !this.#closed) {
			cursorTo(out as NodeJS.WritableStream & { columns?: number }, 0);
			clearLine(out, 0);
			out.write(`${text}\n`);
			if (!this.#busy) this.#showPrompt();
			return;
		}
		out.write(`${text}\n`);
	}

	#info(text: string): void {
		this.#print(this.#style("dim", text));
	}

	#warn(text: string): void {
		this.#print(this.#style("yellow", text));
	}

	#printError(error: unknown): void {
		this.#print(`${this.#style("red", "error:")} ${errorMessage(error)}`);
	}

	#printEntry(entry: ChatEntry, chatName?: string): void {
		if (this.#printed.has(entry.ref) && !chatName) return;
		this.#printed.add(entry.ref);
		this.#print(
			formatChatLine(
				{
					ref: entry.ref,
					time: entry.at,
					sender: entry.sender,
					body: entry.body,
					mine: entry.mine,
					edited: entry.edited,
					...(chatName ? { chatName } : {}),
				},
				this.#style,
			),
		);
	}

	/** Run tasks one at a time so output from commands and events never interleaves. */
	#enqueue(task: () => Promise<void>): Promise<void> {
		this.#queue = this.#queue.then(task).catch((error: unknown) => this.#printError(error));
		return this.#queue;
	}

	// ------------------------------------------------------------- lifecycle

	async run(): Promise<void> {
		const signal = this.#options.signal;
		this.#info("Loading chats…");
		for (const warning of await this.#service.load()) this.#warn(warning);
		const me = this.#service.me;
		this.#print(
			`${this.#style("bold", "LINE")} — signed in as ${this.#style("green", me.displayName || me.mid || "?")}. ` +
				`${this.#service.book.size} chat(s). Type ${this.#style("bold", "/help")} for commands, ${this.#style("bold", "/list")} to see chats.`,
		);

		const rl = createInterface({
			input: this.#io.input,
			output: this.#io.output,
			terminal: this.#io.terminal,
			historySize: 200,
			completer: (line: string): [string[], string] => {
				if (!line.startsWith("/") || /\s/.test(line)) return [[], line];
				const hits = SLASH_COMMANDS.map((command) => `/${command.name}`).filter((name) =>
					name.startsWith(line),
				);
				return [hits, line];
			},
		});
		this.#rl = rl;

		const done = new Promise<void>((resolve) => {
			rl.once("close", () => resolve());
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
		rl.on("line", (line) => {
			void this.#enqueue(async () => {
				this.#busy = true;
				try {
					await this.#handleLine(line);
				} finally {
					this.#busy = false;
					this.#showPrompt();
				}
			});
		});
		// Ctrl+C clears a half-typed line; on an empty line it exits.
		rl.on("SIGINT", () => {
			if (rl.line) rl.write(null, { ctrl: true, name: "u" });
			else rl.close();
		});

		const stop = this.#service.start({
			onMessage: ({ entry, conversation, edited }) => {
				void this.#enqueue(async () => {
					if (this.#current?.mid === entry.chatMid) {
						if (edited) this.#printed.delete(entry.ref);
						this.#printEntry(entry);
					} else if (!entry.mine) {
						this.#printEntry(entry, conversation.name);
					}
				});
			},
			onCall: () => {
				void this.#enqueue(async () => this.#warn("Incoming call (answer it on another device)."));
			},
			onError: (error) => this.#printError(error),
		});

		if (this.#options.open) {
			const target = this.#options.open;
			void this.#enqueue(() => this.#open(target));
		}
		void this.#enqueue(async () => this.#showPrompt());

		await done;
		this.#closed = true;
		rl.close();
		// Let piped input finish: stdin EOF closes readline before queued lines
		// have run. On Ctrl+C/abort, do not wait for a request that may hang.
		if (!signal.aborted) await this.#queue;
		await stop();
		if (this.#io.terminal) this.#io.output.write("\n");
		this.#info("Bye.");
	}

	// ------------------------------------------------------------- commands

	#requireCurrent(): Conversation | undefined {
		if (!this.#current) {
			this.#warn("No chat is open. Use /list, then /open <n>.");
			return undefined;
		}
		return this.#current;
	}

	#requireRef(value: string | undefined): ChatEntry | undefined {
		const ref = parseRef(value);
		if (ref === undefined) {
			this.#warn("Give a message reference, e.g. #12 (shown before each message).");
			return undefined;
		}
		const entry = this.#service.entry(ref);
		if (!entry) this.#warn(`Message #${ref} is no longer available.`);
		return entry;
	}

	#setCurrent(conversation: Conversation | undefined): void {
		this.#current = conversation;
		this.#service.activeChat = conversation?.mid;
	}

	async #open(query: string): Promise<void> {
		const book = this.#service.book;
		let conversation: Conversation | undefined;
		if (!query.trim()) {
			conversation = book.nextUnread();
			if (!conversation) {
				this.#info("No unread chats. Use /list, then /open <n>.");
				return;
			}
		} else {
			const result = book.resolve(query);
			if ("error" in result) {
				this.#warn(result.error);
				for (const candidate of result.candidates ?? []) {
					this.#info(`  ${candidate.name}  ${candidate.mid}`);
				}
				return;
			}
			conversation = result.conversation;
		}
		conversation = await this.#service.conversationFor(conversation.mid);
		this.#setCurrent(conversation);
		book.markRead(conversation.mid);
		this.#print(
			`${this.#style("bold", `── ${conversation.name} `)}${this.#style(
				"dim",
				`(${KIND_LABEL[conversation.kind]} ${conversation.mid})`,
			)}`,
		);
		await this.#showHistory(conversation, this.#options.historySize);
	}

	async #showHistory(conversation: Conversation, limit: number): Promise<void> {
		const entries = await this.#service.history(conversation, limit);
		if (!entries.length) {
			this.#info("(no messages)");
			return;
		}
		for (const entry of entries) {
			this.#printed.delete(entry.ref);
			this.#printEntry(entry);
		}
	}

	#list(filter: string): void {
		const rows = this.#service.book.list(filter || undefined);
		if (!rows.length) {
			this.#info(filter ? `No chats match "${filter}".` : "No chats.");
			return;
		}
		const shown = rows.slice(0, LIST_LIMIT);
		const width = String(shown.length).length;
		for (const [index, row] of shown.entries()) {
			const number = String(index + 1).padStart(width);
			const unread = row.unread ? this.#style("yellow", ` (${row.unread})`) : "";
			const current = row.mid === this.#current?.mid ? this.#style("green", " *") : "";
			const last = row.lastText ? this.#style("dim", `  ${truncate(row.lastText, 40)}`) : "";
			this.#print(
				`${number}. ${this.#style("bold", truncate(row.name, 32))}${unread}${current} ${this.#style(
					"dim",
					KIND_LABEL[row.kind],
				)}${last}`,
			);
		}
		if (rows.length > shown.length) {
			this.#info(`… ${rows.length - shown.length} more. Narrow with /list <name>.`);
		}
	}

	#help(): void {
		const width = Math.max(...SLASH_COMMANDS.map((command) => command.usage.length));
		this.#print(this.#style("bold", "Type a message and press Enter to send it to the open chat."));
		for (const command of SLASH_COMMANDS) {
			this.#print(`  ${command.usage.padEnd(width)}  ${this.#style("dim", command.summary)}`);
		}
		this.#info("Start a message with // to send text that begins with /.");
	}

	async #send(chatMid: string, text: string, relatedMessageId?: string): Promise<void> {
		const entry = await this.#service.sendText(chatMid, text, relatedMessageId);
		if (entry && this.#current?.mid === chatMid) this.#printEntry(entry);
	}

	async #handleLine(line: string): Promise<void> {
		const input = parseInput(line);
		if (input.type === "empty") return;
		if (input.type === "text") {
			const current = this.#requireCurrent();
			if (current) await this.#send(current.mid, input.text);
			return;
		}

		switch (input.name) {
			case "help":
				this.#help();
				return;
			case "list":
				this.#list(input.rest.trim());
				return;
			case "open":
				await this.#open(input.rest);
				return;
			case "close":
				this.#setCurrent(undefined);
				return;
			case "history": {
				const current = this.#requireCurrent();
				if (!current) return;
				const count = input.args[0] ? Number(input.args[0]) : this.#options.historySize;
				if (!Number.isInteger(count) || count <= 0 || count > 200) {
					this.#warn("History size must be an integer from 1 to 200.");
					return;
				}
				await this.#showHistory(current, count);
				return;
			}
			case "reply": {
				const entry = this.#requireRef(input.args[0]);
				if (!entry) return;
				const text = restAfterFirst(input.rest);
				if (!text) {
					this.#warn("Usage: /reply <#ref> <text>");
					return;
				}
				await this.#send(entry.chatMid, text, entry.id);
				return;
			}
			case "react": {
				const entry = this.#requireRef(input.args[0]);
				if (!entry) return;
				const type = resolveReaction(input.args[1] ?? "NICE");
				await this.#service.react(entry, type);
				this.#info(`Reacted ${String(type)}.`);
				return;
			}
			case "unsend": {
				const entry = this.#requireRef(input.args[0]);
				if (!entry) return;
				await this.#service.unsend(entry);
				this.#info("Message unsent.");
				return;
			}
			case "read": {
				const current = this.#requireCurrent();
				if (!current) return;
				this.#info(
					(await this.#service.markRead(current.mid))
						? "Marked as read."
						: "Nothing to mark as read.",
				);
				return;
			}
			case "file": {
				const current = this.#requireCurrent();
				if (!current) return;
				const path = unquote(input.rest);
				if (!path) {
					this.#warn("Usage: /file <path>");
					return;
				}
				const sent = await this.#service.sendFile(current, path);
				this.#info(`Sent ${sent.type}: ${sent.filename}`);
				return;
			}
			case "save": {
				const entry = this.#requireRef(input.args[0]);
				if (!entry) return;
				const saved = await this.#service.save(
					entry,
					unquote(restAfterFirst(input.rest)) || undefined,
				);
				this.#info(`Saved ${saved.size} bytes to ${saved.path}`);
				return;
			}
			case "refresh":
				for (const warning of await this.#service.load()) this.#warn(warning);
				this.#info(`${this.#service.book.size} chat(s).`);
				return;
			case "me": {
				const me = this.#service.me;
				this.#print(`${this.#style("bold", me.displayName || "(unknown)")}  ${me.mid ?? ""}`);
				if (me.statusMessage) this.#info(me.statusMessage);
				return;
			}
			case "quit":
				this.#rl?.close();
				return;
			default:
				this.#warn(`Unknown command /${input.name}. Type /help.`);
		}
	}
}
