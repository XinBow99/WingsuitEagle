import type { Conversation, ConversationKind } from "./conversations.ts";
import { formatClock } from "./format.ts";
import type { ChatEntry } from "./service.ts";
import { fitWidth, textWidth, truncateWidth, wrapWidth } from "./text.ts";

/**
 * Pure rendering of the k9s-style full-screen client. `renderScreen` turns a
 * model into exactly `height` lines of exactly `width` columns; the app only
 * owns state and terminal I/O.
 */

export type KindFilter = "all" | ConversationKind;

export const KIND_TITLE: Record<KindFilter, string> = {
	all: "all",
	user: "friends",
	group: "groups",
	square: "openchat",
};

const KIND_LABEL: Record<ConversationKind, string> = {
	user: "friend",
	group: "group",
	square: "openchat",
};

export interface Theme {
	logo: string;
	label: string;
	value: string;
	key: string;
	hint: string;
	border: string;
	title: string;
	titleCount: string;
	titleFilter: string;
	tableHeader: string;
	row: string;
	rowUnread: string;
	rowSelected: string;
	dim: string;
	sender: string;
	senderMine: string;
	entrySelected: string;
	crumb: string;
	crumbActive: string;
	info: string;
	warn: string;
	error: string;
	cursor: string;
	promptText: string;
	ghost: string;
}

/** 256-color theme modeled on k9s defaults. */
export const COLOR_THEME: Theme = {
	logo: "38;5;41;1",
	label: "38;5;214",
	value: "38;5;255;1",
	key: "38;5;33;1",
	hint: "38;5;246",
	border: "38;5;39",
	title: "38;5;51;1",
	titleCount: "38;5;201;1",
	titleFilter: "38;5;214;1",
	tableHeader: "38;5;255;1",
	row: "38;5;117",
	rowUnread: "38;5;214;1",
	rowSelected: "38;5;16;48;5;51",
	dim: "38;5;244",
	sender: "38;5;51;1",
	senderMine: "38;5;48;1",
	entrySelected: "48;5;237",
	crumb: "38;5;16;48;5;214",
	crumbActive: "38;5;16;48;5;51;1",
	info: "38;5;51",
	warn: "38;5;214",
	error: "38;5;196;1",
	cursor: "7",
	promptText: "38;5;255",
	ghost: "38;5;240",
};

/** No colors: emphasis with bold/dim and selection with reverse video. */
export const MONO_THEME: Theme = Object.fromEntries(
	Object.keys(COLOR_THEME).map((key) => [key, ""]),
) as unknown as Theme;
Object.assign(MONO_THEME, {
	logo: "1",
	value: "1",
	key: "1",
	title: "1",
	titleCount: "1",
	titleFilter: "1",
	tableHeader: "1",
	rowUnread: "1",
	rowSelected: "7",
	dim: "2",
	sender: "1",
	senderMine: "1",
	entrySelected: "7",
	crumb: "7",
	crumbActive: "7;1",
	error: "1",
	cursor: "7",
	ghost: "2",
} satisfies Partial<Theme>);

export interface Seg {
	text: string;
	style?: string;
}

function sgr(style: string | undefined, text: string): string {
	if (!style || !text) return text;
	return `\u001b[${style}m${text}\u001b[0m`;
}

/** Paint segments into exactly `width` columns, truncating or padding. */
export function paint(segs: readonly Seg[], width: number, fill?: string): string {
	let out = "";
	let used = 0;
	for (const seg of segs) {
		if (used >= width) break;
		let text = seg.text;
		const w = textWidth(text);
		if (used + w > width) text = truncateWidth(text, width - used, "");
		used += textWidth(text);
		out += sgr(seg.style, text);
	}
	if (used < width) out += sgr(fill, " ".repeat(width - used));
	return out;
}

function withBase(segs: readonly Seg[], base: string | undefined): Seg[] {
	if (!base) return [...segs];
	return segs.map((seg) => ({ ...seg, style: seg.style ? `${seg.style};${base}` : base }));
}

export interface PromptModel {
	kind: "command" | "filter";
	text: string;
	/** Completion shown after the text (k9s-style ghost suggestion). */
	suggestion?: string;
}

export interface ChatsModel {
	rows: readonly Conversation[];
	selected: number;
	offset: number;
	kind: KindFilter;
	filter: string;
}

export interface ComposerModel {
	text: string;
	cursor: number;
	active: boolean;
	replyTo?: ChatEntry;
}

export interface ChatModel {
	conversation: Conversation;
	entries: readonly ChatEntry[];
	/** Index of the selected entry; undefined follows the newest message. */
	selected?: number;
	/** First visible line of the message area (kept stable while moving). */
	top: number;
	loading: boolean;
	composer: ComposerModel;
}

export interface FlashModel {
	text: string;
	level: "info" | "warn" | "error";
}

export interface HeaderModel {
	account: string;
	mid: string;
	profile: string;
	device: string;
	unread: number;
	chats: number;
	version: string;
}

export interface ScreenModel {
	width: number;
	height: number;
	theme: Theme;
	header: HeaderModel;
	hints: ReadonlyArray<readonly [string, string]>;
	prompt?: PromptModel;
	view: "chats" | "chat";
	chats: ChatsModel;
	chat?: ChatModel;
	help?: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]>;
	crumbs: readonly string[];
	flash?: FlashModel;
	/** Shown in the frame title while waiting for a key (react picker, confirm). */
	banner?: string;
}

export interface RenderResult {
	lines: string[];
	/** Adjusted scroll positions for the app to keep. */
	chatsOffset: number;
	chatTop: number;
	/** Rows available for the chats table (for paging). */
	tableRows: number;
}

export interface Layout {
	headerRows: number;
	promptRows: number;
	boxRows: number;
	crumbRows: number;
}

export function layout(width: number, height: number, promptOpen: boolean): Layout {
	const headerRows = height >= 18 && width >= 60 ? 5 : 0;
	const promptRows = promptOpen ? 3 : 0;
	const crumbRows = 1;
	const boxRows = Math.max(3, height - headerRows - promptRows - crumbRows);
	return { headerRows, promptRows, boxRows, crumbRows };
}

/** Keep `selected` inside a window of `visible` rows starting at `offset`. */
export function scrollOffset(
	offset: number,
	selected: number,
	visible: number,
	total: number,
): number {
	if (visible <= 0) return 0;
	let next = offset;
	if (selected < next) next = selected;
	if (selected >= next + visible) next = selected - visible + 1;
	return Math.max(0, Math.min(next, Math.max(0, total - visible)));
}

const LOGO = [
	" _     ___ _   _ _____",
	"| |   |_ _| \\ | | ____|",
	"| |    | ||  \\| |  _|",
	"| |___ | || |\\  | |___",
	"|_____|___|_| \\_|_____|",
];
const LOGO_WIDTH = Math.max(...LOGO.map((line) => line.length));

function renderHeader(model: ScreenModel, rows: number): string[] {
	if (!rows) return [];
	const { theme, header, width } = model;
	const info: Array<[string, string]> = [
		["Account:", header.account],
		["MID:", header.mid],
		["Profile:", header.profile],
		["Device:", header.device],
		["Unread:", `${header.unread} / ${header.chats} chats`],
	];
	const infoWidth = Math.min(40, Math.max(28, Math.floor(width * 0.3)));
	const showLogo = width >= 100;
	const logoWidth = showLogo ? LOGO_WIDTH + 2 : 0;
	const hintsWidth = Math.max(0, width - infoWidth - logoWidth);

	// Lay hints out in columns of `rows` entries, k9s style.
	const columns: Array<Array<readonly [string, string]>> = [];
	for (let i = 0; i < model.hints.length; i += rows) columns.push(model.hints.slice(i, i + rows));
	const colWidths = columns.map(
		(column) =>
			Math.max(...column.map(([key, label]) => textWidth(key) + 3 + textWidth(label))) + 2,
	);
	let fitted = 0;
	let usedWidth = 0;
	for (const colWidth of colWidths) {
		if (usedWidth + colWidth > hintsWidth) break;
		usedWidth += colWidth;
		fitted += 1;
	}

	const lines: string[] = [];
	for (let row = 0; row < rows; row++) {
		const [label, value] = info[row] ?? ["", ""];
		// Keep a gap before the hint columns even when the value is cut.
		const left = `${paint(
			[
				{ text: " " },
				{ text: label.padEnd(9), style: theme.label },
				{ text: value, style: theme.value },
			],
			infoWidth - 2,
		)}  `;
		const hintSegs: Seg[] = [];
		for (let col = 0; col < fitted; col++) {
			const hint = columns[col]![row];
			const cell = hint ? `<${hint[0]}> ${hint[1]}` : "";
			const pad = " ".repeat(Math.max(0, colWidths[col]! - textWidth(cell)));
			if (hint) {
				hintSegs.push({ text: `<${hint[0]}>`, style: theme.key });
				hintSegs.push({ text: ` ${hint[1]}`, style: theme.hint });
			}
			hintSegs.push({ text: pad });
		}
		const middle = paint(hintSegs, hintsWidth);
		const right = showLogo ? paint([{ text: LOGO[row] ?? "", style: theme.logo }], logoWidth) : "";
		lines.push(left + middle + right);
	}
	return lines;
}

function renderPrompt(model: ScreenModel): string[] {
	const prompt = model.prompt;
	if (!prompt) return [];
	const { theme, width } = model;
	const inner = width - 2;
	const sigil = prompt.kind === "command" ? ":" : "/";
	const ghost = prompt.suggestion?.startsWith(prompt.text)
		? prompt.suggestion.slice(prompt.text.length)
		: "";
	const content = paint(
		[
			{ text: ` ${sigil}`, style: theme.titleFilter },
			{ text: prompt.text, style: theme.promptText },
			{ text: " ", style: theme.cursor },
			{ text: ghost, style: theme.ghost },
		],
		inner,
	);
	const border = theme.titleFilter || theme.border;
	return [
		sgr(border, `┌${"─".repeat(inner)}┐`),
		`${sgr(border, "│")}${content}${sgr(border, "│")}`,
		sgr(border, `└${"─".repeat(inner)}┘`),
	];
}

function titleSegs(model: ScreenModel): Seg[] {
	const { theme } = model;
	if (model.banner) return [{ text: ` ${model.banner} `, style: theme.titleFilter }];
	if (model.help) {
		return [
			{ text: " Help", style: theme.title },
			{ text: ` (line v${model.header.version}) `, style: theme.dim },
		];
	}
	if (model.view === "chat" && model.chat) {
		const { conversation, entries } = model.chat;
		return [
			{ text: ` ${truncateWidth(conversation.name, 40)}`, style: theme.title },
			{ text: `(${KIND_LABEL[conversation.kind]})`, style: theme.title },
			{ text: `[${entries.length}] `, style: theme.titleCount },
		];
	}
	const chats = model.chats;
	const segs: Seg[] = [
		{ text: " Chats", style: theme.title },
		{ text: `(${KIND_TITLE[chats.kind]})`, style: theme.title },
	];
	if (chats.filter) segs.push({ text: `</${chats.filter}>`, style: theme.titleFilter });
	segs.push({ text: `[${chats.rows.length}] `, style: theme.titleCount });
	return segs;
}

function boxTop(model: ScreenModel): string {
	const { theme, width } = model;
	const inner = width - 2;
	const title = titleSegs(model);
	const titleWidth = Math.min(
		inner,
		title.reduce((sum, seg) => sum + textWidth(seg.text), 0),
	);
	const left = Math.max(0, Math.floor((inner - titleWidth) / 2));
	const right = Math.max(0, inner - titleWidth - left);
	return (
		sgr(theme.border, `┌${"─".repeat(left)}`) +
		paint(title, titleWidth) +
		sgr(theme.border, `${"─".repeat(right)}┐`)
	);
}

function boxed(model: ScreenModel, inner: string): string {
	return `${sgr(model.theme.border, "│")}${inner}${sgr(model.theme.border, "│")}`;
}

function centered(text: string, width: number, style?: string): string {
	const pad = Math.max(0, Math.floor((width - textWidth(text)) / 2));
	return paint([{ text: " ".repeat(pad) }, { text, style }], width);
}

function renderChatsTable(
	model: ScreenModel,
	rows: number,
	inner: number,
): { lines: string[]; offset: number } {
	const { theme } = model;
	const chats = model.chats;
	const typeW = 9;
	const unreadW = 7;
	const lastW = 12;
	const nameW = Math.max(12, Math.min(36, Math.floor(inner * 0.3)));
	const previewW = Math.max(0, inner - 1 - nameW - typeW - unreadW - lastW - 4);
	const row = (name: string, type: string, unread: string, last: string, preview: string) =>
		` ${fitWidth(name, nameW)} ${fitWidth(type, typeW)} ${fitWidth(unread, unreadW, "right")} ${fitWidth(last, lastW)} ${fitWidth(preview, previewW)}`;

	const lines = [
		paint(
			[{ text: row("NAME", "TYPE", "UNREAD", "LAST", "PREVIEW"), style: theme.tableHeader }],
			inner,
		),
	];
	const bodyRows = Math.max(0, rows - 1);
	const total = chats.rows.length;
	const selected = Math.min(chats.selected, Math.max(0, total - 1));
	const offset = scrollOffset(chats.offset, selected, bodyRows, total);
	if (!total) {
		const message = chats.filter ? `No chats match /${chats.filter}` : "No chats";
		lines.push(centered(message, inner, theme.dim));
	}
	for (let i = offset; i < Math.min(total, offset + bodyRows); i++) {
		const conversation = chats.rows[i]!;
		const style =
			i === selected ? theme.rowSelected : conversation.unread ? theme.rowUnread : theme.row;
		const text = row(
			conversation.name,
			KIND_LABEL[conversation.kind],
			conversation.unread ? String(conversation.unread) : "",
			conversation.lastActivity ? formatClock(conversation.lastActivity) : "",
			(conversation.lastText ?? "").replace(/\s+/g, " "),
		);
		lines.push(paint([{ text, style }], inner, i === selected ? style : undefined));
	}
	while (lines.length < rows) lines.push(paint([], inner));
	return { lines: lines.slice(0, rows), offset };
}

interface Block {
	start: number;
	lines: Seg[][];
}

/** "↳ Mina: original text" for a reply; the original is looked up in the same chat. */
function replyLine(original: ChatEntry | undefined, width: number): string {
	if (!original) return "↳ reply to an earlier message";
	const text = `↳ ${original.sender}: ${original.body.replace(/\s+/g, " ")}`;
	return truncateWidth(text, width);
}

function entryBlock(entry: ChatEntry, inner: number, theme: Theme, original?: ChatEntry): Seg[][] {
	const avail = Math.max(10, inner - 2);
	const bodyWidth = Math.max(8, Math.min(avail - 4, Math.floor(avail * 0.75)));
	const body = wrapWidth(entry.body || " ", bodyWidth);
	const clock = formatClock(entry.at);
	const lines: Seg[][] = [];
	const quote = entry.replyToId ? replyLine(original, bodyWidth) : undefined;
	if (entry.mine) {
		// Own messages are right-aligned with a one-column margin, like a chat app.
		const meta = `#${entry.ref}  ${clock}${entry.edited ? "  edited" : ""}  `;
		const width = textWidth(meta) + textWidth(entry.sender);
		lines.push([
			{ text: " ".repeat(Math.max(0, inner - 1 - width)) },
			{ text: meta, style: theme.dim },
			{ text: entry.sender, style: theme.senderMine },
		]);
		if (quote) {
			lines.push([
				{ text: " ".repeat(Math.max(0, inner - 1 - textWidth(quote))) },
				{ text: quote, style: theme.dim },
			]);
		}
		for (const line of body) {
			lines.push([{ text: " ".repeat(Math.max(0, inner - 1 - textWidth(line))) }, { text: line }]);
		}
	} else {
		lines.push([
			{ text: " " },
			{ text: entry.sender, style: theme.sender },
			{ text: `  ${clock}  #${entry.ref}${entry.edited ? "  edited" : ""}`, style: theme.dim },
		]);
		if (quote) lines.push([{ text: "   " }, { text: quote, style: theme.dim }]);
		for (const line of body) lines.push([{ text: "   " }, { text: line }]);
	}
	return lines;
}

function renderComposer(model: ScreenModel, chat: ChatModel, inner: number): string[] {
	const { theme } = model;
	const lines: string[] = [paint([{ text: "─".repeat(inner), style: theme.dim }], inner)];
	const composer = chat.composer;
	if (composer.replyTo) {
		const target = composer.replyTo;
		lines.push(
			paint(
				[
					{ text: " ↳ Replying to ", style: theme.dim },
					{ text: target.sender, style: theme.sender },
					{ text: `: ${target.body.replace(/\s+/g, " ")}`, style: theme.dim },
				],
				inner,
			),
		);
	}
	if (!composer.active && !composer.text) {
		lines.push(
			paint(
				[
					{
						text: " Press i to write a message, ↑/↓ to select one, ? for help",
						style: theme.ghost,
					},
				],
				inner,
			),
		);
		return lines;
	}
	const prefix = composer.active ? " › " : " · ";
	const room = Math.max(4, inner - textWidth(prefix) - 1);
	const chars = [...composer.text.replace(/\n/g, "⏎")];
	const cursor = Math.min(composer.cursor, chars.length);
	// Scroll horizontally so the cursor stays visible.
	let start = 0;
	while (textWidth(chars.slice(start, cursor).join("")) > room - 1) start += 1;
	let visible = "";
	let used = 0;
	let end = start;
	for (; end < chars.length; end++) {
		const w = textWidth(chars[end]!);
		if (used + w > room) break;
		visible += chars[end];
		used += w;
	}
	const beforeCursor = chars.slice(start, cursor).join("");
	const atCursor = chars[cursor] ?? " ";
	const afterCursor = chars.slice(cursor + 1, end).join("");
	const segs: Seg[] = [{ text: prefix, style: composer.active ? theme.titleFilter : theme.dim }];
	if (composer.active) {
		segs.push({ text: beforeCursor, style: theme.promptText });
		segs.push({ text: atCursor, style: theme.cursor });
		segs.push({ text: afterCursor, style: theme.promptText });
	} else {
		segs.push({ text: visible, style: theme.dim });
	}
	lines.push(paint(segs, inner));
	return lines;
}

function renderChat(
	model: ScreenModel,
	chat: ChatModel,
	rows: number,
	inner: number,
): { lines: string[]; top: number } {
	const { theme } = model;
	const composer = renderComposer(model, chat, inner);
	const area = Math.max(1, rows - composer.length);

	const blocks: Block[] = [];
	let total = 0;
	const byId = new Map<string, ChatEntry>();
	for (const entry of chat.entries) if (entry.id) byId.set(entry.id, entry);
	for (const entry of chat.entries) {
		const original = entry.replyToId ? byId.get(entry.replyToId) : undefined;
		const lines = entryBlock(entry, inner, theme, original);
		blocks.push({ start: total, lines });
		total += lines.length;
	}

	let top: number;
	const selected = chat.selected;
	if (selected === undefined || !blocks[selected]) {
		top = Math.max(0, total - area);
	} else {
		const block = blocks[selected];
		const end = block.start + block.lines.length;
		top = Math.min(chat.top, Math.max(0, total - area));
		if (block.start < top) top = block.start;
		if (end > top + area) top = Math.max(0, Math.min(block.start, end - area));
	}

	const lines: string[] = [];
	if (chat.loading && !chat.entries.length) {
		for (let i = 0; i < area; i++) {
			lines.push(
				i === Math.floor(area / 2)
					? centered("Loading messages…", inner, theme.dim)
					: paint([], inner),
			);
		}
	} else if (!chat.entries.length) {
		for (let i = 0; i < area; i++) {
			lines.push(
				i === Math.floor(area / 2)
					? centered("No messages yet", inner, theme.dim)
					: paint([], inner),
			);
		}
	} else {
		const flat: Array<{ segs: Seg[]; selected: boolean }> = [];
		blocks.forEach((block, index) => {
			for (const segs of block.lines) flat.push({ segs, selected: index === selected });
		});
		const window = flat.slice(top, top + area);
		// Pin short conversations to the bottom, like a chat app.
		for (let i = window.length; i < area; i++) lines.push(paint([], inner));
		for (const line of window) {
			const fill = line.selected ? theme.entrySelected : undefined;
			lines.push(paint(withBase(line.segs, fill), inner, fill));
		}
	}
	return { lines: [...lines, ...composer].slice(0, rows), top };
}

function renderHelp(model: ScreenModel, rows: number, inner: number): string[] {
	const { theme } = model;
	const sections = model.help ?? [];
	const columnWidth = Math.max(28, Math.floor((inner - 2) / Math.max(1, sections.length)));
	const columns = sections.map(([title, keys]) => [
		[{ text: title.toUpperCase(), style: theme.label }] as Seg[],
		...keys.map(
			([key, label]) =>
				[
					{ text: fitWidth(`<${key}>`, 12), style: theme.key },
					{ text: label, style: theme.hint },
				] as Seg[],
		),
	]);
	const fitted = Math.max(1, Math.min(columns.length, Math.floor((inner - 2) / columnWidth)));
	const used = 2 + fitted * columnWidth;
	const lines: string[] = [paint([], inner)];
	const height = Math.max(0, ...columns.map((column) => column.length));
	for (let row = 0; row < height; row++) {
		const cells = columns
			.slice(0, fitted)
			.map((column) => paint(column[row] ?? [], Math.min(columnWidth, inner - 2)));
		lines.push(`  ${cells.join("")}${" ".repeat(Math.max(0, inner - used))}`);
	}
	while (lines.length < rows) lines.push(paint([], inner));
	return lines.slice(0, rows);
}

function renderCrumbs(model: ScreenModel): string {
	const { theme, width } = model;
	const segs: Seg[] = [];
	model.crumbs.forEach((crumb, index) => {
		const active = index === model.crumbs.length - 1;
		segs.push({ text: ` <${crumb}> `, style: active ? theme.crumbActive : theme.crumb });
		segs.push({ text: " " });
	});
	const left = segs.reduce((sum, seg) => sum + textWidth(seg.text), 0);
	if (model.flash) {
		const style = theme[model.flash.level];
		const room = Math.max(0, width - left - 1);
		const text = truncateWidth(model.flash.text.replace(/\s+/g, " "), room);
		segs.push({ text: " ".repeat(Math.max(0, room - textWidth(text))) });
		segs.push({ text, style });
	}
	return paint(segs, width);
}

export function renderScreen(model: ScreenModel): RenderResult {
	const width = Math.max(20, model.width);
	const height = Math.max(6, model.height);
	const sized = { ...model, width, height };
	const parts = layout(width, height, Boolean(model.prompt));
	const inner = width - 2;
	const innerRows = parts.boxRows - 2;

	let body: string[];
	let chatsOffset = model.chats.offset;
	let chatTop = model.chat?.top ?? 0;
	if (model.help) {
		body = renderHelp(sized, innerRows, inner);
	} else if (model.view === "chat" && model.chat) {
		const result = renderChat(sized, model.chat, innerRows, inner);
		body = result.lines;
		chatTop = result.top;
	} else {
		const result = renderChatsTable(sized, innerRows, inner);
		body = result.lines;
		chatsOffset = result.offset;
	}

	const lines = [
		...renderHeader(sized, parts.headerRows),
		...renderPrompt(sized),
		boxTop(sized),
		...body.map((line) => boxed(sized, line)),
		sgr(model.theme.border, `└${"─".repeat(inner)}┘`),
		renderCrumbs(sized),
	];
	return {
		lines: lines.slice(0, height),
		chatsOffset,
		chatTop,
		tableRows: Math.max(1, innerRows - 1),
	};
}
