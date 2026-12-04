import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { LineApp } from "../src/tui/line-app.ts";
import { ScreenApp } from "../src/tui/screen-app.ts";
import { stripAnsi, textWidth } from "../src/tui/text.ts";
import { FAMILY, createFakeSession, waitFor } from "./fake-session.ts";

function collect(stream: PassThrough): { text: () => string } {
	let text = "";
	stream.on("data", (chunk: Buffer) => {
		text += chunk.toString("utf8");
	});
	return { text: () => text };
}

test("line mode lists chats, opens one, sends, replies, and shows notifications", async () => {
	const session = createFakeSession();
	const input = new PassThrough();
	const output = new PassThrough();
	const out = collect(output);
	const app = new LineApp(
		session.service,
		{
			historySize: 20,
			style: (_style, text) => text,
			signal: new AbortController().signal,
		},
		{ input, output, terminal: false },
	);
	input.end(["/list", "/open family", "hello", "/reply #2 ok", "/bogus", "/quit", ""].join("\n"));
	await app.run();
	const text = out.text();

	// Background message from a chat that was not open is shown with its chat name.
	assert.match(text, /#1 \d\d:\d\d \[Alicia\] Alicia: yo/);
	// The unread chat is listed first with its counter.
	assert.match(text, /1\. Alicia \(1\) friend {2}yo/);
	assert.match(text, /Family group/);
	// Opening shows the history with a reference number.
	assert.match(text, /── Family \(group c/);
	assert.match(text, /#2 \d\d:\d\d Alicia: dinner\? 今晚吃什麼/);
	assert.match(text, /#3 \d\d:\d\d You: hello/);
	assert.match(text, /#4 \d\d:\d\d You: ok/);
	assert.match(text, /Unknown command \/bogus/);
	assert.match(text, /Bye\./);
	// Control characters from LINE never reach the terminal.
	assert.ok(!text.includes("\u001b[31m"));

	assert.equal(session.listenCalls.length, 1);
	const listenOptions = session.listenCalls[0] as {
		talk: boolean;
		square: boolean;
		signal: AbortSignal;
	};
	assert.equal(listenOptions.talk, true);
	assert.equal(listenOptions.square, false);
	assert.equal(listenOptions.signal.aborted, true, "listening stops when the client exits");

	assert.deepEqual(session.sent, [
		{ to: FAMILY, text: "hello", e2ee: true },
		{ to: FAMILY, text: "ok", e2ee: true, relatedMessageId: "1001" },
	]);
});

test("line mode asks for a chat before sending and reports unknown names", async () => {
	const session = createFakeSession();
	const input = new PassThrough();
	const output = new PassThrough();
	const out = collect(output);
	const app = new LineApp(
		session.service,
		{ historySize: 5, style: (_style, text) => text, signal: new AbortController().signal },
		{ input, output, terminal: false },
	);
	input.end(["hello", "/open", "/close", "/open nobody", ""].join("\n"));
	await app.run();
	const text = out.text();

	assert.match(text, /No chat is open/);
	// `/open` with no argument jumps to the latest unread chat (Alicia's 1:1).
	assert.match(text, /── Alicia \(friend u/);
	assert.match(text, /No chat matches "nobody"/);
	assert.equal(session.sent.length, 0);
});

function key(name: string, extra: Record<string, unknown> = {}) {
	return { name, ...extra };
}

function typeText(app: ScreenApp, text: string): void {
	for (const char of text) app.handleKey(char, { name: char.toLowerCase(), sequence: char });
}

test("full-screen mode: navigate, open, write, reply, filter, and quit", async () => {
	const session = createFakeSession();
	const input = new PassThrough();
	const output = Object.assign(new PassThrough(), { columns: 110, rows: 30 });
	output.resume();
	const controller = new AbortController();
	const app = new ScreenApp(
		session.service,
		{
			historySize: 50,
			color: true,
			signal: controller.signal,
			profile: "default",
			device: "ANDROIDSECONDARY",
			version: "0.0.0",
		},
		{ input, output, terminal: true },
	);
	const running = app.run();
	const frame = () => stripAnsi(app.render().join("\n"));
	const assertFrameFits = () => {
		const lines = app.render();
		assert.equal(lines.length, 30);
		for (const line of lines) assert.equal(textWidth(line), 110, JSON.stringify(stripAnsi(line)));
	};

	await waitFor(() => frame().includes("Alicia"), "chats table");
	let screen = frame();
	assert.match(screen, /Account: +Me/);
	assert.match(screen, /<enter> Open/);
	assert.match(screen, /Chats\(all\)\[3\]/);
	assert.match(screen, /NAME +TYPE +UNREAD +LAST +PREVIEW/);
	assert.match(screen, /Alicia +friend +1 +\d\d:\d\d +yo/);
	assert.match(screen, /家族群組🎉 +group/);
	assert.match(screen, /\[Alicia\] Alicia: yo/, "incoming message flashes");
	assert.match(screen, / <chats> /);
	assertFrameFits();

	// Filter with `/`.
	app.handleKey("/", key("slash"));
	typeText(app, "fam");
	screen = frame();
	assert.match(screen, /\/fam/);
	assert.match(screen, /Chats\(all\)<\/fam>\[1\]/);
	app.handleKey("\r", key("return"));
	app.handleKey(undefined, key("escape"));
	assert.match(frame(), /Chats\(all\)\[3\]/);

	// `:groups` switches the table like a k9s resource.
	app.handleKey(":", key(":"));
	typeText(app, "gro");
	assert.match(frame(), /:gro ups/, "ghost completion after the cursor");
	app.handleKey("\t", key("tab"));
	app.handleKey("\r", key("return"));
	assert.match(frame(), /Chats\(groups\)\[2\]/);
	app.handleKey("0", key("0", { sequence: "0" }));
	assert.match(frame(), /Chats\(all\)\[3\]/);

	// Move to Family and open it.
	const rows = session.service.book.list();
	const familyIndex = rows.findIndex((row) => row.mid === FAMILY);
	for (let i = 0; i < familyIndex; i++) app.handleKey("j", key("j"));
	app.handleKey("\r", key("return"));
	await waitFor(() => frame().includes("dinner?"), "history");
	screen = frame();
	assert.match(screen, /Family\(group\)\[1\]/);
	assert.match(screen, /<chats> +<Family>/);
	assert.match(screen, /Alicia {2}\d\d:\d\d {2}#2/);
	assert.match(screen, /Press i to write a message/);
	assertFrameFits();

	// Write and send.
	app.handleKey("i", key("i"));
	typeText(app, "hi 你好");
	assert.match(frame(), /› hi 你好/);
	app.handleKey("\r", key("return"));
	await waitFor(() => session.sent.length === 1, "send");
	await waitFor(() => /#3 {2}\d\d:\d\d {2}You/.test(frame()), "own message");
	assert.deepEqual(session.sent[0], { to: FAMILY, text: "hi 你好", e2ee: true });
	app.handleKey(undefined, key("escape"));

	// Select Alicia's message and reply to it.
	app.handleKey("k", key("k"));
	app.handleKey("k", key("k"));
	app.handleKey("r", key("r"));
	assert.match(frame(), /↳ Replying to Alicia: dinner\?/);
	typeText(app, "7pm");
	app.handleKey("\r", key("return"));
	await waitFor(() => session.sent.length === 2, "reply");
	assert.deepEqual(session.sent[1], {
		to: FAMILY,
		text: "7pm",
		e2ee: true,
		relatedMessageId: "1001",
	});
	assertFrameFits();

	// Help overlay, back to the table, then :q.
	app.handleKey(undefined, key("escape"));
	app.handleKey("?", key("?"));
	assert.match(frame(), /GENERAL/);
	app.handleKey("?", key("?"));
	app.handleKey(undefined, key("escape"));
	assert.match(frame(), /Chats\(all\)/);
	app.handleKey(":", key(":"));
	typeText(app, "q");
	app.handleKey("\r", key("return"));
	await running;
	assert.equal((session.listenCalls[0] as { signal: AbortSignal }).signal.aborted, true);
});

test("full-screen mode quits on ctrl-c and renders without colors", async () => {
	const session = createFakeSession();
	const input = new PassThrough();
	const output = Object.assign(new PassThrough(), { columns: 60, rows: 12 });
	output.resume();
	const app = new ScreenApp(
		session.service,
		{
			historySize: 10,
			color: false,
			signal: new AbortController().signal,
			profile: "default",
			device: "IOS",
			version: "0.0.0",
		},
		{ input, output, terminal: true },
	);
	const running = app.run();
	await waitFor(() => stripAnsi(app.render().join("\n")).includes("Alicia"), "chats");
	const lines = app.render();
	assert.equal(lines.length, 12);
	for (const line of lines) assert.equal(textWidth(line), 60);
	// Small terminals drop the header; selection still shows via reverse video.
	assert.doesNotMatch(stripAnsi(lines.join("\n")), /Account:/);
	assert.ok(lines.some((line) => line.includes("\u001b[7m")));
	assert.ok(!lines.some((line) => line.includes("\u001b[38;5")), "no colors");
	app.handleKey("\u0003", key("c", { ctrl: true }));
	await running;
});
