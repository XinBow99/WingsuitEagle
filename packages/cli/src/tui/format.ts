export type TextStyle = "bold" | "dim" | "red" | "green" | "yellow" | "cyan";
export type Styler = (style: TextStyle, text: string) => string;

export const plainStyler: Styler = (_style, text) => text;

const CONTENT_LABELS: Readonly<Record<string, string>> = {
	IMAGE: "Image",
	VIDEO: "Video",
	AUDIO: "Audio",
	STICKER: "Sticker",
	FILE: "File",
	LOCATION: "Location",
	CONTACT: "Contact",
	CALL: "Call",
	GIFT: "Gift",
	POSTNOTIFICATION: "Post",
	RICH: "Rich message",
	FLEX: "Flex message",
	LINK: "Link",
	APPLINK: "App link",
	MUSIC: "Music",
	PAYMENT: "Payment",
	CHATEVENT: "Chat event",
	GROUPBOARD: "Group board",
	HTML: "HTML",
	PDF: "PDF",
};

/** Content types whose payload can be fetched with `getData()`. */
export const MEDIA_CONTENT_TYPES: ReadonlySet<string> = new Set([
	"IMAGE",
	"VIDEO",
	"AUDIO",
	"FILE",
]);

export function toEpochMs(value: unknown): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	const number = typeof value === "bigint" ? Number(value) : Number(value);
	return Number.isFinite(number) && number > 0 ? number : undefined;
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

/** `HH:MM` for today, `MM/DD HH:MM` otherwise (local time zone). */
export function formatClock(value: unknown, now: Date = new Date()): string {
	const ms = toEpochMs(value);
	if (ms === undefined) return "--:--";
	const date = new Date(ms);
	const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
	const sameDay =
		date.getFullYear() === now.getFullYear() &&
		date.getMonth() === now.getMonth() &&
		date.getDate() === now.getDate();
	return sameDay ? time : `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${time}`;
}

/**
 * Readable body for a message: its text, or a `[Sticker]`-style label for
 * non-text content. Multi-line text is kept but indented by the caller.
 */
export function describeContent(
	contentType: unknown,
	text: string | undefined,
	metadata?: Record<string, string>,
): string {
	const type = typeof contentType === "string" ? contentType.toUpperCase() : "NONE";
	if (type === "NONE" || type === "" || contentType === 0 || contentType === undefined) {
		return text ?? "";
	}
	const label = CONTENT_LABELS[type] ?? type.toLowerCase();
	if (type === "FILE" && metadata?.FILE_NAME) return `[${label}: ${metadata.FILE_NAME}]`;
	if (type === "STICKER" && metadata?.STKTXT) return `[${label}: ${metadata.STKTXT}]`;
	if (text) return `[${label}] ${text}`;
	return `[${label}]`;
}

export interface ChatLine {
	/** Short reference number used by /reply, /react, /save. */
	ref?: number;
	time?: unknown;
	sender: string;
	body: string;
	mine?: boolean;
	edited?: boolean;
	/** Set when the line is a notification from a chat that is not open. */
	chatName?: string;
}

/** `#12 10:31 Alice: hello` (with an optional `[Chat]` prefix). */
export function formatChatLine(line: ChatLine, style: Styler = plainStyler, now?: Date): string {
	const ref = line.ref === undefined ? "" : `${style("dim", `#${line.ref}`)} `;
	const time = style("dim", formatClock(line.time, now));
	const chat = line.chatName ? `${style("yellow", `[${line.chatName}]`)} ` : "";
	const sender = line.mine ? style("green", line.sender) : style("cyan", line.sender);
	const edited = line.edited ? ` ${style("dim", "(edited)")}` : "";
	const body = line.body.replace(/\r?\n/g, "\n    ");
	return `${ref}${time} ${chat}${style("bold", sender)}: ${body}${edited}`;
}

/** Keep a line on one row in listings. */
export function truncate(text: string, width: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= width) return flat;
	return `${flat.slice(0, Math.max(0, width - 1))}…`;
}
