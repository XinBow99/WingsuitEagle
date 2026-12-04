import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { runCli } from "../src/cli.ts";
import { ConversationBook, conversationKindOf } from "../src/tui/conversations.ts";
import { describeContent, formatChatLine, formatClock, truncate } from "../src/tui/format.ts";
import { parseInput, parseRef, restAfterFirst } from "../src/tui/input.ts";
import { RefTable } from "../src/tui/refs.ts";
import {
	COLOR_THEME,
	MONO_THEME,
	type ScreenModel,
	renderScreen,
	scrollOffset,
} from "../src/tui/render.ts";
import { suggestCommand } from "../src/tui/screen-app.ts";
import {
	fitWidth,
	sanitize,
	stripAnsi,
	textWidth,
	truncateWidth,
	wrapWidth,
} from "../src/tui/text.ts";

const U1 = `u${"1".repeat(32)}`;
const U2 = `u${"2".repeat(32)}`;
const C1 = `c${"a".repeat(32)}`;
const M1 = `m${"b".repeat(32)}`;

function sampleBook(): ConversationBook {
	const book = new ConversationBook();
	book.upsert({ mid: U1, name: "Alice", kind: "user" });
	book.upsert({ mid: U2, name: "Alicia", kind: "user" });
	book.upsert({ mid: C1, name: "Family", kind: "group" });
	book.upsert({ mid: M1, name: "TypeScript JP", kind: "square" });
	return book;
}

test("conversationKindOf maps MID prefixes", () => {
	assert.equal(conversationKindOf(U1), "user");
	assert.equal(conversationKindOf(C1), "group");
	assert.equal(conversationKindOf("r123"), "group");
	assert.equal(conversationKindOf(M1), "square");
	assert.equal(conversationKindOf("p123"), undefined);
});

test("list sorts by recent activity and numbers resolve against the last list", () => {
	const book = sampleBook();
	book.touch(C1, { at: 1_000, text: "dinner?" });
	book.touch(U2, { at: 2_000, text: "hi", unread: true });
	const rows = book.list();
	assert.deepEqual(
		rows.map((row) => row.name),
		["Alicia", "Family", "Alice", "TypeScript JP"],
	);
	const first = book.resolve("1");
	assert.ok("conversation" in first);
	assert.equal(first.conversation.mid, U2);
	assert.equal(book.indexOf(C1), 2);

	const filtered = book.list("fam");
	assert.equal(filtered.length, 1);
	const again = book.resolve("1");
	assert.ok("conversation" in again);
	assert.equal(again.conversation.mid, C1);
	assert.ok("error" in book.resolve("2"));
});

test("resolve accepts MIDs, exact names, and unique substrings", () => {
	const book = sampleBook();
	const byMid = book.resolve(C1);
	assert.ok("conversation" in byMid && byMid.conversation.name === "Family");

	const exact = book.resolve("alice");
	assert.ok("conversation" in exact && exact.conversation.mid === U1);

	const partial = book.resolve("script");
	assert.ok("conversation" in partial && partial.conversation.mid === M1);

	const ambiguous = book.resolve("ali");
	assert.ok("error" in ambiguous);
	assert.equal(ambiguous.candidates?.length, 2);

	assert.ok("error" in book.resolve("nobody"));
	assert.ok("error" in book.resolve("3"), "numbers need a prior /list");
});

test("resolve adds unseen well-formed MIDs as placeholders", () => {
	const book = new ConversationBook();
	const mid = `u${"f".repeat(32)}`;
	const result = book.resolve(mid);
	assert.ok("conversation" in result);
	assert.equal(result.conversation.name, mid);
	assert.equal(book.size, 1);
});

test("unread counters, markRead, and nextUnread", () => {
	const book = sampleBook();
	book.touch(U1, { at: 10, unread: true });
	book.touch(U1, { at: 20, unread: true });
	book.touch(C1, { at: 30, unread: true });
	assert.equal(book.totalUnread(), 3);
	assert.equal(book.nextUnread()?.mid, C1);
	book.markRead(C1);
	assert.equal(book.nextUnread()?.mid, U1);
	book.markRead(U1);
	assert.equal(book.nextUnread(), undefined);
	assert.equal(book.totalUnread(), 0);
});

test("touch keeps the newest preview and upsert keeps activity", () => {
	const book = sampleBook();
	book.touch(U1, { at: 50, text: "new" });
	book.touch(U1, { at: 40, text: "old" });
	assert.equal(book.get(U1)?.lastText, "new");
	book.upsert({ mid: U1, name: "Alice (work)" });
	assert.equal(book.get(U1)?.lastActivity, 50);
	assert.equal(book.get(U1)?.name, "Alice (work)");
});

test("parseInput separates messages from slash commands", () => {
	assert.deepEqual(parseInput("   "), { type: "empty" });
	assert.deepEqual(parseInput("hello /world"), { type: "text", text: "hello /world" });
	assert.deepEqual(parseInput("//shrug"), { type: "text", text: "/shrug" });
	assert.deepEqual(parseInput("/open  Family Chat "), {
		type: "command",
		name: "open",
		args: ["Family", "Chat"],
		rest: "Family Chat",
	});
	assert.equal((parseInput("/LS") as { name: string }).name, "list");
	assert.equal((parseInput("/q") as { name: string }).name, "quit");
	assert.equal((parseInput("/r #3 ok") as { name: string }).name, "reply");
});

test("parseRef and restAfterFirst", () => {
	assert.equal(parseRef("#12"), 12);
	assert.equal(parseRef("7"), 7);
	assert.equal(parseRef("0"), undefined);
	assert.equal(parseRef("abc"), undefined);
	assert.equal(parseRef(undefined), undefined);
	assert.equal(restAfterFirst("#3 hello  there"), "hello  there");
	assert.equal(restAfterFirst("#3"), "");
});

test("describeContent labels non-text messages", () => {
	assert.equal(describeContent("NONE", "hi"), "hi");
	assert.equal(describeContent(undefined, "hi"), "hi");
	assert.equal(describeContent("IMAGE", ""), "[Image]");
	assert.equal(describeContent("FILE", "", { FILE_NAME: "a.pdf" }), "[File: a.pdf]");
	assert.equal(describeContent("STICKER", "", { STKTXT: "[OK]" }), "[Sticker: [OK]]");
	assert.equal(describeContent("SOMETHING_NEW", ""), "[something_new]");
});

test("formatChatLine renders refs, time, chat, and multi-line bodies", () => {
	const now = new Date(2026, 0, 2, 12, 0);
	const today = new Date(2026, 0, 2, 9, 5).getTime();
	const earlier = new Date(2025, 11, 31, 23, 59).getTime();
	assert.equal(formatClock(today, now), "09:05");
	assert.equal(formatClock(earlier, now), "12/31 23:59");
	assert.equal(formatClock(undefined, now), "--:--");
	assert.equal(formatClock(String(today), now), "09:05");

	const line = formatChatLine(
		{ ref: 4, time: today, sender: "Alice", body: "one\ntwo", chatName: "Family", edited: true },
		undefined,
		now,
	);
	assert.equal(line, "#4 09:05 [Family] Alice: one\n    two (edited)");
	assert.equal(truncate("a  b   c", 10), "a b c");
	assert.equal(truncate("abcdefghij", 5), "abcd…");
});

test("RefTable evicts the oldest entries and reports them", () => {
	const evicted: string[] = [];
	const refs = new RefTable<string>(2, (value) => evicted.push(value));
	assert.equal(refs.nextRef, 1);
	assert.equal(refs.add("a"), 1);
	assert.equal(refs.add("b"), 2);
	assert.equal(refs.add("c"), 3);
	assert.equal(refs.get(1), undefined);
	assert.equal(refs.get(3), "c");
	assert.equal(refs.size, 2);
	assert.deepEqual(evicted, ["a"]);
	assert.throws(() => new RefTable(0));
});

test("text width counts CJK and emoji as two columns", () => {
	assert.equal(textWidth("abc"), 3);
	assert.equal(textWidth("你好"), 4);
	assert.equal(textWidth("한국어"), 6);
	assert.equal(textWidth("🎉"), 2);
	assert.equal(textWidth("e\u0301"), 1);
	assert.equal(textWidth("\u001b[31mred\u001b[0m"), 3);
	assert.equal(truncateWidth("你好世界", 5), "你好…");
	assert.equal(fitWidth("你好", 6), "你好  ");
	assert.equal(fitWidth("ab", 4, "right"), "  ab");
	assert.equal(textWidth(fitWidth("家族群組🎉abc", 7)), 7);
});

test("wrapWidth breaks at spaces, and anywhere in CJK text", () => {
	assert.deepEqual(wrapWidth("hello brave new world", 11), ["hello brave", "new world"]);
	assert.deepEqual(wrapWidth("今天晚上一起吃飯嗎", 6), ["今天晚", "上一起", "吃飯嗎"]);
	assert.deepEqual(wrapWidth("a\nb", 10), ["a", "b"]);
	assert.deepEqual(wrapWidth("abcdefgh", 3), ["abc", "def", "gh"]);
});

test("sanitize strips escape sequences and control characters", () => {
	assert.equal(sanitize("hi\u001b[2J\u001b]0;title\u0007 there"), "hi there");
	assert.equal(sanitize("a\tb\r\nc\u0000"), "a  b\nc");
	assert.equal(formatChatLine({ sender: "x", body: sanitize("\u001b[31mred") }), "--:-- x: red");
});

function sampleModel(overrides: Partial<ScreenModel> = {}): ScreenModel {
	const book = sampleBook();
	book.touch(U1, { at: Date.now(), text: "hello 你好", unread: true });
	return {
		width: 100,
		height: 24,
		theme: COLOR_THEME,
		header: {
			account: "Me",
			mid: U1,
			profile: "default",
			device: "IOS",
			unread: 1,
			chats: 4,
			version: "1.0.0",
		},
		hints: [
			["enter", "Open"],
			["/", "Filter"],
		],
		view: "chats",
		chats: { rows: book.list(), selected: 0, offset: 0, kind: "all", filter: "" },
		crumbs: ["chats"],
		...overrides,
	};
}

test("renderScreen fills every row to the exact width at many sizes", () => {
	for (const [width, height] of [
		[20, 6],
		[40, 10],
		[80, 24],
		[100, 24],
		[160, 50],
	] as const) {
		for (const theme of [COLOR_THEME, MONO_THEME]) {
			const result = renderScreen(
				sampleModel({ width, height, theme, flash: { text: "新訊息 [Family] hi", level: "info" } }),
			);
			assert.equal(result.lines.length, height, `${width}x${height}`);
			for (const line of result.lines)
				assert.equal(textWidth(line), width, `${width}x${height}: ${stripAnsi(line)}`);
		}
	}
});

test("renderScreen draws the k9s-style header, table, title, and crumbs", () => {
	const text = stripAnsi(renderScreen(sampleModel()).lines.join("\n"));
	assert.match(text, /Account: Me/);
	assert.match(text, /<enter> Open/);
	assert.match(text, /\|_____\|/, "logo on wide terminals");
	assert.match(text, /┌─+ Chats\(all\)\[4\] ─+┐/);
	assert.match(text, /│ NAME +TYPE +UNREAD +LAST +PREVIEW/);
	assert.match(text, /│ Alice +friend +1 +\d\d:\d\d +hello 你好/);
	assert.match(text, / <chats> /);
});

test("scrollOffset keeps the selection visible", () => {
	assert.equal(scrollOffset(0, 5, 10, 50), 0);
	assert.equal(scrollOffset(0, 12, 10, 50), 3);
	assert.equal(scrollOffset(10, 4, 10, 50), 4);
	assert.equal(scrollOffset(45, 49, 10, 50), 40);
	assert.equal(scrollOffset(3, 0, 10, 2), 0);
});

test("suggestCommand completes k9s-style commands", () => {
	assert.equal(suggestCommand("gr"), "groups");
	assert.equal(suggestCommand("fr"), "friends");
	assert.equal(suggestCommand("oc"), "oc");
	assert.equal(suggestCommand("zz"), undefined);
	assert.equal(suggestCommand(""), undefined);
});

test("line tui is listed, rejects --json, and is not MCP-executable", async () => {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const options = {
		stdout: (chunk: string) => stdout.push(chunk),
		stderr: (chunk: string) => stderr.push(chunk),
		interactive: false,
		color: false,
		handleSignals: false,
		env: { ...process.env, LINEJS_HOME: "/tmp/linejs-cli-test-home" },
		cwd: "/tmp/linejs-cli-test-cwd",
	};
	assert.equal((await runCli(["commands", "--json"], options)).exitCode, 0);
	const listed = JSON.parse(stdout.join("")).commands.find(
		(command: { name: string }) => command.name === "tui",
	);
	assert.ok(listed);
	assert.equal(listed.mcpExecutable, false);

	const result = await runCli(["tui", "--json"], options);
	assert.equal(result.exitCode, 2);
	assert.match(stderr.join(""), /no JSON mode/);
});
