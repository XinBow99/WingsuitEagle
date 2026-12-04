export type ParsedInput =
	| { type: "empty" }
	| { type: "text"; text: string }
	| { type: "command"; name: string; args: string[]; rest: string };

/** Short forms accepted for the slash commands. */
export const COMMAND_ALIASES: Readonly<Record<string, string>> = {
	ls: "list",
	l: "list",
	o: "open",
	h: "history",
	r: "reply",
	f: "file",
	q: "quit",
	exit: "quit",
	"?": "help",
};

export interface SlashCommandHelp {
	name: string;
	usage: string;
	summary: string;
}

export const SLASH_COMMANDS: readonly SlashCommandHelp[] = [
	{ name: "list", usage: "/list [filter]", summary: "List chats (alias /ls)." },
	{
		name: "open",
		usage: "/open [n|mid|name]",
		summary: "Open a chat; with no argument, the latest chat with unread messages (alias /o).",
	},
	{ name: "history", usage: "/history [n]", summary: "Show the last n messages (alias /h)." },
	{ name: "close", usage: "/close", summary: "Leave the current chat." },
	{
		name: "reply",
		usage: "/reply <#ref> <text>",
		summary: "Reply to a message by its #ref number (alias /r).",
	},
	{
		name: "react",
		usage: "/react <#ref> <type>",
		summary: "React with NICE, LOVE, FUN, AMAZING, SAD, or OMG.",
	},
	{ name: "unsend", usage: "/unsend <#ref>", summary: "Unsend one of your messages." },
	{ name: "read", usage: "/read", summary: "Mark the current chat as read." },
	{
		name: "file",
		usage: "/file <path>",
		summary: "Send an image, video, audio, or file (alias /f).",
	},
	{ name: "save", usage: "/save <#ref> [path]", summary: "Download a message's media." },
	{ name: "refresh", usage: "/refresh", summary: "Reload chats and contacts." },
	{ name: "me", usage: "/me", summary: "Show your profile." },
	{ name: "help", usage: "/help", summary: "Show this help (alias /?)." },
	{ name: "quit", usage: "/quit", summary: "Exit (alias /q, Ctrl+D)." },
];

export function resolveCommandName(name: string): string {
	const lower = name.toLowerCase();
	return COMMAND_ALIASES[lower] ?? lower;
}

/**
 * Parse one line typed at the prompt. Lines starting with `/` are commands;
 * `//text` sends the literal text `/text`. Anything else is a message.
 */
export function parseInput(line: string): ParsedInput {
	if (!line.trim()) return { type: "empty" };
	if (line.startsWith("//")) return { type: "text", text: line.slice(1) };
	if (!line.startsWith("/")) return { type: "text", text: line };

	const body = line.slice(1).trimEnd();
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(body);
	if (!match) return { type: "command", name: "", args: [], rest: "" };
	const rest = match[2] ?? "";
	return {
		type: "command",
		name: resolveCommandName(match[1]!),
		args: rest.split(/\s+/).filter(Boolean),
		rest,
	};
}

/** Accept `12` or `#12` as a message reference number. */
export function parseRef(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const match = /^#?(\d+)$/.exec(value.trim());
	if (!match) return undefined;
	const ref = Number(match[1]);
	return Number.isSafeInteger(ref) && ref > 0 ? ref : undefined;
}

/** Text after the first whitespace-separated word of `rest`. */
export function restAfterFirst(rest: string): string {
	const match = /^\S+\s+([\s\S]*)$/.exec(rest.trim());
	return match ? match[1]! : "";
}
