import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import { loadWebAssets, WebServer, type WebServerOptions } from "../src/server/web-server.ts";
import { handshake, SecureChannel, type Fetcher } from "../web/secure.js";
import { ALICIA, FAMILY, ME, createFakeSession, waitFor } from "./fake-session.ts";
import { CliError } from "../src/errors.ts";
import { selfSignedCertificate } from "./tls-cert.ts";

const TOKEN = "test-token-0123456789";

async function startServer(options: Partial<WebServerOptions> = {}) {
	const session = createFakeSession();
	await session.service.load();
	const server = new WebServer({
		service: session.service,
		token: TOKEN,
		historySize: 20,
		assets: await loadWebAssets(),
		version: "0.0.0",
		heartbeatMs: 50,
		...options,
	});
	const address = await server.listen(0, "127.0.0.1");
	const origin = `${options.tls ? "https" : "http"}://127.0.0.1:${address.port}`;
	const auth = { Authorization: `Bearer ${TOKEN}` };
	return { session, server, origin, auth };
}

/** A fetch that behaves like the page: relative paths and a cookie jar. */
function browserFetch(origin: string) {
	const jar = { cookie: "", lastRpcBody: new Uint8Array() as Uint8Array };
	const fetcher: Fetcher = async function (this: unknown, path, init) {
		// window.fetch throws "Illegal invocation" when called as a method of something else.
		if (this !== undefined) throw new TypeError("Illegal invocation");
		const headers = new Headers(init.headers);
		if (jar.cookie) headers.set("Cookie", jar.cookie);
		if (path === "/api/rpc") jar.lastRpcBody = init.body as Uint8Array;
		const response = await fetch(`${origin}${path}`, { ...init, headers });
		const setCookie = response.headers.get("set-cookie");
		if (setCookie) jar.cookie = setCookie.split(";")[0]!;
		return response;
	};
	return { fetcher, jar };
}

/** Collect an event stream's text in the background. */
async function readStream(url: string, headers: Record<string, string>, signal: AbortSignal) {
	const response = await fetch(url, { headers, signal });
	const stream = { status: response.status, text: "" };
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	void (async () => {
		for (;;) {
			const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
			if (done) return;
			stream.text += decoder.decode(value, { stream: true });
		}
	})();
	return stream;
}

interface RawResponse {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	body: string;
}

/** HTTPS request that trusts only the given certificate. */
async function httpsCall(
	url: string,
	ca: string,
	options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawResponse> {
	return await new Promise((resolve, reject) => {
		const req = httpsRequest(
			url,
			{ method: options.method ?? "GET", headers: options.headers, ca, servername: "localhost" },
			(response) => {
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => (body += chunk));
				response.on("end", () =>
					resolve({ status: response.statusCode ?? 0, headers: response.headers, body }),
				);
			},
		);
		req.on("error", reject);
		req.end(options.body);
	});
}

/** fetch() always sends its own Sec-Fetch-* headers; node:http lets a test pick them. */
async function rawGet(url: string, headers: Record<string, string>): Promise<number> {
	return await new Promise((resolve, reject) => {
		request(url, { headers }, (response) => {
			response.resume();
			resolve(response.statusCode ?? 0);
		})
			.on("error", reject)
			.end();
	});
}

async function jsonOf(response: Response): Promise<any> {
	return await response.json();
}

test("serves the Markdown module and the on-demand KaTeX and highlight.js files", async () => {
	const { server, origin } = await startServer();
	try {
		const csp = (await fetch(`${origin}/`)).headers.get("content-security-policy") ?? "";
		assert.match(csp, /font-src 'self'/);
		for (const [path, type] of [
			["/markdown.js", /text\/javascript/],
			["/vendor/katex/katex.mjs", /text\/javascript/],
			["/vendor/katex/katex.min.css", /text\/css/],
			["/vendor/katex/fonts/KaTeX_Main-Regular.woff2", /font\/woff2/],
			["/vendor/highlight.min.js", /text\/javascript/],
		] as const) {
			const response = await fetch(`${origin}${path}`);
			assert.equal(response.status, 200, path);
			assert.match(response.headers.get("content-type") ?? "", type, path);
			await response.arrayBuffer();
		}
		// Every font the stylesheet asks for first (woff2) is served.
		const css = await (await fetch(`${origin}/vendor/katex/katex.min.css`)).text();
		for (const [, font] of css.matchAll(/url\((fonts\/[^)]+\.woff2)\)/g)) {
			assert.equal((await fetch(`${origin}/vendor/katex/${font}`)).status, 200, font);
		}

		// Assets carry an ETag, so a reload revalidates instead of refetching.
		const first = await fetch(`${origin}/app.js`);
		const etag = first.headers.get("etag");
		assert.ok(etag);
		await first.arrayBuffer();
		const again = await fetch(`${origin}/app.js`, { headers: { "If-None-Match": etag } });
		assert.equal(again.status, 304);
		assert.equal((await again.arrayBuffer()).byteLength, 0);
	} finally {
		await server.close();
	}
});

test("serves the frontend with a strict CSP and keeps the API behind the token", async () => {
	const { server, origin } = await startServer();
	try {
		const page = await fetch(`${origin}/`);
		assert.equal(page.status, 200);
		assert.match(page.headers.get("content-type") ?? "", /text\/html/);
		const csp = page.headers.get("content-security-policy") ?? "";
		assert.match(csp, /script-src 'self'/);
		assert.match(csp, /require-trusted-types-for 'script'/);
		assert.match(csp, /frame-ancestors 'none'/);
		assert.equal(page.headers.get("x-content-type-options"), "nosniff");
		const html = await page.text();
		assert.match(html, /<script type="module" src="\/app.js">/);
		assert.equal((await fetch(`${origin}/app.js`)).status, 200);
		assert.equal((await fetch(`${origin}/secure.js`)).status, 200);
		assert.deepEqual(await jsonOf(await fetch(`${origin}/api/config`)), {
			encryption: "app",
			tls: false,
			unlock: "none",
		});
		assert.equal((await fetch(`${origin}/../package.json`)).status, 404);
		assert.equal((await fetch(`${origin}/app.js`, { method: "POST" })).status, 404);

		// No credentials → 401, for the API and the event stream alike.
		assert.equal((await fetch(`${origin}/api/state`)).status, 401);
		assert.equal((await fetch(`${origin}/api/events`)).status, 401);
		assert.equal(
			(await fetch(`${origin}/api/state`, { headers: { Authorization: "Bearer wrong" } })).status,
			401,
		);
	} finally {
		await server.close();
	}
});

test("trades the token for an HttpOnly session cookie and rejects cross-site requests", async () => {
	const { server, origin } = await startServer({ appEncryption: false });
	try {
		const wrong = await fetch(`${origin}/api/session`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: "nope-nope-nope" }),
		});
		assert.equal(wrong.status, 401);

		const notJson = await fetch(`${origin}/api/session`, {
			method: "POST",
			headers: { "Content-Type": "text/plain" },
			body: JSON.stringify({ token: TOKEN }),
		});
		assert.equal(notJson.status, 415, "simple (CORS-safelisted) requests are refused");

		const signIn = await fetch(`${origin}/api/session`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: TOKEN }),
		});
		assert.equal(signIn.status, 204);
		const cookie = signIn.headers.get("set-cookie") ?? "";
		assert.match(cookie, /^linejs_session=[\w-]{20,};/);
		assert.match(cookie, /HttpOnly/);
		assert.match(cookie, /SameSite=Strict/);
		const session = cookie.split(";")[0]!;

		assert.equal(
			(await fetch(`${origin}/api/session`, { headers: { Cookie: session } })).status,
			204,
		);
		assert.equal(
			(await fetch(`${origin}/api/state`, { headers: { Cookie: session } })).status,
			200,
		);

		// Fetch Metadata: another site (even another localhost port) is refused.
		const crossSite = await fetch(`${origin}/api/state`, {
			headers: { Cookie: session, "Sec-Fetch-Site": "same-site", "Sec-Fetch-Mode": "cors" },
		});
		assert.equal(crossSite.status, 403);
		const foreignOrigin = await fetch(`${origin}/api/chats/${FAMILY}/read`, {
			method: "POST",
			headers: { Cookie: session, Origin: "http://evil.example" },
		});
		assert.equal(foreignOrigin.status, 403);
		// A top-level navigation to the page from elsewhere still works.
		const navigation = {
			"Sec-Fetch-Site": "cross-site",
			"Sec-Fetch-Mode": "navigate",
			"Sec-Fetch-Dest": "document",
		};
		assert.equal(await rawGet(`${origin}/`, navigation), 200);
		assert.equal(await rawGet(`${origin}/api/state`, { ...navigation, Cookie: session }), 403);

		const signOut = await fetch(`${origin}/api/session`, {
			method: "DELETE",
			headers: { Cookie: session },
		});
		assert.equal(signOut.status, 204);
		assert.equal(
			(await fetch(`${origin}/api/state`, { headers: { Cookie: session } })).status,
			401,
		);
	} finally {
		await server.close();
	}
});

test("exposes chats, history, sending, replies, and uploads as JSON", async () => {
	const { session, server, origin, auth } = await startServer({ appEncryption: false });
	try {
		const state = await jsonOf(await fetch(`${origin}/api/state`, { headers: auth }));
		assert.equal(state.me.mid, ME);
		assert.deepEqual(state.reactions, ["NICE", "LOVE", "FUN", "AMAZING", "SAD", "OMG"]);
		assert.equal(
			state.maxUploadBytes,
			50 * 1024 * 1024,
			"the frontend checks sizes before uploading",
		);
		const names = state.conversations.map((chat: { name: string }) => chat.name);
		assert.ok(names.includes("Family"));
		assert.ok(names.includes("家族群組🎉"), "control characters are stripped by the backend");
		assert.ok(names.includes("Alicia"));

		const history = await jsonOf(
			await fetch(`${origin}/api/chats/${FAMILY}/messages`, { headers: auth }),
		);
		assert.equal(history.conversation.name, "Family");
		assert.equal(history.messages.length, 1);
		const [first] = history.messages;
		assert.equal(first.sender, "Alicia");
		assert.equal(first.senderMid, ALICIA);
		assert.equal(first.body, "dinner? 今晚吃什麼");
		assert.equal(first.media, false);
		assert.equal("handle" in first, false, "LINE objects never leave the backend");

		const sent = await fetch(`${origin}/api/chats/${FAMILY}/messages`, {
			method: "POST",
			headers: { ...auth, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "7pm", replyTo: first.ref }),
		});
		assert.equal(sent.status, 201);
		const { message } = await jsonOf(sent);
		assert.equal(message.mine, true);
		assert.equal(message.body, "7pm");
		assert.deepEqual(message.replyTo, {
			id: "1001",
			ref: first.ref,
			senderMid: ALICIA,
			sender: "Alicia",
			body: "dinner? 今晚吃什麼",
		});

		// Replies from others name the message they answer; unknown originals keep only the id.
		session.deliver({
			id: "1002",
			from: ALICIA,
			to: FAMILY,
			toType: "GROUP",
			text: "ok!",
			relatedMessageId: String(message.id ?? "1001"),
			messageRelationType: "REPLY",
			createdTime: Date.now(),
		});
		session.deliver({
			id: "1003",
			from: ALICIA,
			to: FAMILY,
			toType: "GROUP",
			text: "about last week",
			relatedMessageId: "424242",
			messageRelationType: 3,
			createdTime: Date.now() + 1,
		});
		session.deliver({
			id: "1004",
			from: ALICIA,
			to: FAMILY,
			toType: "GROUP",
			text: "forwarded",
			relatedMessageId: "1001",
			messageRelationType: "FORWARD",
			createdTime: Date.now() + 2,
		});
		await session.service.idle();
		const threaded = await jsonOf(
			await fetch(`${origin}/api/chats/${FAMILY}/messages`, { headers: auth }),
		);
		const byId = (id: string) =>
			threaded.messages.find((entry: { id?: string }) => entry.id === id);
		if (message.id) assert.equal(byId("1002").replyTo.ref, message.ref);
		assert.equal(byId("1002").replyTo.sender, "You");
		assert.deepEqual(byId("1003").replyTo, { id: "424242" });
		assert.equal(byId("1004").replyTo, undefined, "forwards are not replies");
		assert.deepEqual(session.sent.at(-1), {
			to: FAMILY,
			text: "7pm",
			e2ee: true,
			relatedMessageId: "1001",
		});

		const empty = await fetch(`${origin}/api/chats/${FAMILY}/messages`, {
			method: "POST",
			headers: { ...auth, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "   " }),
		});
		assert.equal(empty.status, 400);
		assert.equal(
			(await fetch(`${origin}/api/chats/not%20a%20mid/messages`, { headers: auth })).status,
			400,
		);
		assert.equal(
			(await fetch(`${origin}/api/messages/999999/media`, { headers: auth })).status,
			404,
		);
		assert.equal(
			(await fetch(`${origin}/api/messages/${first.ref}/media`, { headers: auth })).status,
			404,
		);
		const othersUnsend = await fetch(`${origin}/api/messages/${first.ref}`, {
			method: "DELETE",
			headers: auth,
		});
		assert.equal(othersUnsend.status, 403);

		const reacted = await fetch(`${origin}/api/messages/${first.ref}/reactions`, {
			method: "POST",
			headers: { ...auth, "Content-Type": "application/json" },
			body: JSON.stringify({ type: "LOVE" }),
		});
		assert.equal(reacted.status, 204);
		const badReaction = await fetch(`${origin}/api/messages/${first.ref}/reactions`, {
			method: "POST",
			headers: { ...auth, "Content-Type": "application/json" },
			body: JSON.stringify({ type: "EVIL" }),
		});
		assert.equal(badReaction.status, 400);
		const unsent = await fetch(`${origin}/api/messages/${message.ref}`, {
			method: "DELETE",
			headers: auth,
		});
		assert.equal(unsent.status, 204);
		assert.deepEqual(
			session.calls.map((call) => call.method),
			["react", "unsendMessage"],
		);
		const after = await jsonOf(
			await fetch(`${origin}/api/chats/${FAMILY}/messages`, { headers: auth }),
		);
		assert.deepEqual(
			after.messages.map((entry: { body: string }) => entry.body),
			["dinner? 今晚吃什麼", "ok!", "about last week", "forwarded"],
		);

		const upload = await fetch(`${origin}/api/chats/${FAMILY}/media`, {
			method: "POST",
			headers: {
				...auth,
				"Content-Type": "image/png",
				"X-Filename": encodeURIComponent("../照片.png"),
			},
			body: new Uint8Array([137, 80, 78, 71]),
		});
		assert.equal(upload.status, 201);
		assert.deepEqual(await jsonOf(upload), { type: "image", filename: "照片.png" });
		assert.deepEqual(session.uploads, [
			{ oType: "image", to: FAMILY, filename: "照片.png", type: "image/png", size: 4 },
		]);
	} finally {
		await server.close();
	}
});

test("streams incoming messages to the browser over Server-Sent Events", async () => {
	const { session, server, origin, auth } = await startServer({ appEncryption: false });
	const controller = new AbortController();
	try {
		const response = await fetch(`${origin}/api/events`, {
			headers: auth,
			signal: controller.signal,
		});
		assert.equal(response.status, 200);
		assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		let received = "";
		void (async () => {
			for (;;) {
				const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
				if (done) return;
				received += decoder.decode(value, { stream: true });
			}
		})();
		await waitFor(() => received.includes("retry: 3000"), "stream preamble");

		session.deliver({
			id: "live-1",
			from: ALICIA,
			to: FAMILY,
			toType: "GROUP",
			text: "on my way",
			createdTime: Date.now(),
		});
		await waitFor(() => received.includes("event: message"), "message event");
		const frame = received.split("\n\n").find((chunk) => chunk.startsWith("event: message"))!;
		const data = JSON.parse(
			frame
				.split("\n")
				.find((line) => line.startsWith("data: "))!
				.slice(6),
		);
		assert.equal(data.message.body, "on my way");
		assert.equal(data.message.sender, "Alicia");
		assert.equal(data.conversation.mid, FAMILY);
		assert.equal(data.conversation.unread, 1);
		await waitFor(() => received.includes(": ping"), "keep-alive comment");

		const read = await fetch(`${origin}/api/chats/${FAMILY}/read`, {
			method: "POST",
			headers: auth,
		});
		assert.equal(read.status, 204);
		await waitFor(() => received.includes("event: conversation"), "read update");
		assert.match(received, /event: conversation\ndata: \{[^\n]*"unread":0/);
		assert.equal(session.calls.at(-1)?.method, "sendChatChecked");
		assert.equal(session.calls.at(-1)?.request.lastMessageId, "live-1");
	} finally {
		controller.abort();
		await server.close();
	}
});

test("shows stickers: the backend fetches them from LINE's CDN and caches them", async () => {
	const requested: string[] = [];
	const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
	const fakeCdn = (async (input: string | URL | Request) => {
		const url = String(input);
		requested.push(url);
		// This sticker has no animation file, so the still image must be used.
		if (url.endsWith("sticker_animation.png")) return new Response("missing", { status: 404 });
		return new Response(png, { headers: { "Content-Type": "image/png" } });
	}) as typeof fetch;
	const { session, server, origin, auth } = await startServer({
		appEncryption: false,
		fetch: fakeCdn,
	});
	try {
		session.deliver({
			id: "2001",
			from: ALICIA,
			to: FAMILY,
			toType: "GROUP",
			contentType: "STICKER",
			contentMetadata: { STKID: "52002734", STKPKGID: "11537", STKVER: "1", STKOPT: "A S" },
			createdTime: Date.now(),
		});
		await session.service.idle();
		const history = await jsonOf(
			await fetch(`${origin}/api/chats/${FAMILY}/messages`, { headers: auth }),
		);
		const sticker = history.messages.find((entry: { id: string }) => entry.id === "2001");
		assert.deepEqual(sticker.sticker, { id: "52002734", animated: true });
		assert.equal(sticker.contentType, "STICKER");

		const image = await fetch(`${origin}/api/stickers/52002734?animated`, { headers: auth });
		assert.equal(image.status, 200);
		assert.equal(image.headers.get("content-type"), "image/png");
		assert.match(image.headers.get("content-security-policy") ?? "", /sandbox/);
		assert.deepEqual(new Uint8Array(await image.arrayBuffer()), png);
		assert.deepEqual(requested, [
			"https://stickershop.line-scdn.net/stickershop/v1/sticker/52002734/android/sticker_animation.png",
			"https://stickershop.line-scdn.net/stickershop/v1/sticker/52002734/android/sticker.png",
		]);

		// The still image is cached; the missing animation is asked again (it may appear later).
		const again = await fetch(`${origin}/api/stickers/52002734`, { headers: auth });
		assert.equal(again.status, 200);
		assert.equal(requested.length, 2);

		assert.equal((await fetch(`${origin}/api/stickers/12ab`, { headers: auth })).status, 400);
		assert.equal((await fetch(`${origin}/api/stickers/52002734`)).status, 401);
	} finally {
		await server.close();
	}
});

test("app encryption: the handshake proves the token without sending it", async () => {
	const { server, origin } = await startServer();
	try {
		// The token alone is no longer accepted, neither posted nor as a Bearer over plain HTTP.
		const posted = await fetch(`${origin}/api/session`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: TOKEN }),
		});
		assert.equal(posted.status, 400);
		assert.equal(
			(await fetch(`${origin}/api/state`, { headers: { Authorization: `Bearer ${TOKEN}` } }))
				.status,
			401,
		);

		const wrong = browserFetch(origin);
		await assert.rejects(handshake("not-the-token-at-all", wrong.fetcher), /Wrong token/);
		assert.equal(wrong.jar.cookie, "", "no session for a wrong token");

		const sent: string[] = [];
		const page = browserFetch(origin);
		const recording: Fetcher = async (path, init) => {
			if (typeof init.body === "string") sent.push(init.body);
			const { fetcher } = page;
			return await fetcher(path, init);
		};
		await handshake(TOKEN, recording);
		assert.match(page.jar.cookie, /^linejs_session=[\w-]{20,}$/);
		assert.ok(
			sent.every((body) => !body.includes(TOKEN)),
			"the token never crosses the wire",
		);

		// A session made by the handshake cannot fall back to plain JSON.
		assert.equal(
			(await fetch(`${origin}/api/state`, { headers: { Cookie: page.jar.cookie } })).status,
			403,
		);
	} finally {
		await server.close();
	}
});

test("app encryption: API calls, uploads, stickers and events are sealed", async () => {
	const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
	const fakeCdn = (async () =>
		new Response(png, { headers: { "Content-Type": "image/png" } })) as unknown as typeof fetch;
	const { session, server, origin } = await startServer({ fetch: fakeCdn });
	const controller = new AbortController();
	try {
		const page = browserFetch(origin);
		const channel = new SecureChannel(await handshake(TOKEN, page.fetcher), page.fetcher);
		const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes));

		const state = await channel.request("GET", "/api/state");
		assert.equal(state.status, 200);
		assert.equal(decode(state.body).me.mid, ME);
		// What actually crossed the wire was ciphertext.
		assert.ok(!new TextDecoder().decode(page.jar.lastRpcBody).includes("/api/state"));

		const history = decode((await channel.request("GET", `/api/chats/${FAMILY}/messages`)).body);
		const [first] = history.messages;
		const reply = await channel.request("POST", `/api/chats/${FAMILY}/messages`, {
			headers: { "Content-Type": "application/json" },
			body: new TextEncoder().encode(JSON.stringify({ text: "sealed hello", replyTo: first.ref })),
		});
		assert.equal(reply.status, 201);
		assert.equal(session.sent.at(-1)?.text, "sealed hello");

		const upload = await channel.request("POST", `/api/chats/${FAMILY}/media`, {
			headers: { "Content-Type": "image/png", "X-Filename": encodeURIComponent("貼上.png") },
			body: png,
		});
		assert.equal(upload.status, 201);
		assert.deepEqual(session.uploads.at(-1), {
			oType: "image",
			to: FAMILY,
			filename: "貼上.png",
			type: "image/png",
			size: 8,
		});

		const sticker = await channel.request("GET", "/api/stickers/52002734");
		assert.equal(sticker.status, 200);
		assert.equal(sticker.headers["Content-Type"], "image/png");
		assert.deepEqual(new Uint8Array(sticker.body), png);

		const missing = await channel.request("GET", "/api/nothing-here");
		assert.equal(missing.status, 404, "inner errors come back sealed, with their status");
		const nested = await channel.request("POST", "/api/session/handshake");
		assert.equal(nested.status, 404, "session endpoints are not reachable through the channel");

		// Replaying a captured request is refused; tampering does not decrypt.
		const captured = page.jar.lastRpcBody;
		const replay = await fetch(`${origin}/api/rpc`, {
			method: "POST",
			headers: { Cookie: page.jar.cookie },
			body: new Uint8Array(captured),
		});
		assert.equal(replay.status, 409);
		const tampered = new Uint8Array(captured);
		tampered[tampered.length - 1]! ^= 1;
		const forged = await fetch(`${origin}/api/rpc`, {
			method: "POST",
			headers: { Cookie: page.jar.cookie },
			body: tampered,
		});
		assert.equal(forged.status, 401);

		// Live events arrive as `secure` frames only the page can open.
		const stream = await readStream(
			`${origin}/api/events`,
			{ Cookie: page.jar.cookie },
			controller.signal,
		);
		assert.equal(stream.status, 200);
		await waitFor(() => stream.text.includes("retry: 3000"), "stream preamble");
		session.deliver({
			id: "live-9",
			from: ALICIA,
			to: FAMILY,
			toType: "GROUP",
			text: "secret plans",
			createdTime: Date.now(),
		});
		await waitFor(() => stream.text.includes("event: secure"), "sealed event");
		assert.ok(!stream.text.includes("secret plans"), "event content is not readable on the wire");
		assert.ok(!stream.text.includes("event: message"));
		const frame = stream.text.split("\n\n").find((chunk) => chunk.startsWith("event: secure"))!;
		const data = frame
			.split("\n")
			.find((line) => line.startsWith("data: "))!
			.slice(6);
		const event = await channel.openEvent(data);
		assert.equal(event.type, "message");
		assert.equal(event.data.message.body, "secret plans");
		await assert.rejects(channel.openEvent(data), /Replayed event/);
	} finally {
		controller.abort();
		await server.close();
	}
});

test("serves HTTPS with the given certificate", async () => {
	const tls = selfSignedCertificate();
	assert.ok(new X509Certificate(tls.cert).checkHost("localhost"));
	const { server, origin } = await startServer({ tls });
	try {
		assert.equal(server.secure, true);
		const page = await httpsCall(`${origin}/`, tls.cert);
		assert.equal(page.status, 200);
		assert.match(page.body, /<script type="module" src="\/app.js">/);
		// No HSTS for an IP address: it would pin every port of the host.
		assert.equal(page.headers["strict-transport-security"], undefined);
		const named = await httpsCall(`${origin}/`, tls.cert, {
			headers: { Host: "chat.example.test" },
		});
		assert.equal(named.headers["strict-transport-security"], "max-age=86400");

		const config = await httpsCall(`${origin}/api/config`, tls.cert);
		assert.deepEqual(JSON.parse(config.body), { encryption: "app", tls: true, unlock: "none" });
		// Over HTTPS a Bearer client (scripts, curl) may use the plain JSON API.
		const state = await httpsCall(`${origin}/api/state`, tls.cert, {
			headers: { Authorization: `Bearer ${TOKEN}` },
		});
		assert.equal(state.status, 200);
		assert.equal(JSON.parse(state.body).me.mid, ME);

		// An origin that does not match the scheme is refused.
		const plainOrigin = await httpsCall(`${origin}/api/session/handshake`, tls.cert, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: origin.replace("https:", "http:") },
			body: "{}",
		});
		assert.equal(plainOrigin.status, 403);

		// Certificates are verified: an untrusted one fails the connection.
		await assert.rejects(httpsCall(`${origin}/`, selfSignedCertificate().cert));
	} finally {
		await server.close();
	}
});

test("HTTPS sessions use a Secure __Host- cookie", async () => {
	const tls = selfSignedCertificate();
	const { server, origin } = await startServer({ tls, appEncryption: false });
	try {
		const signIn = await httpsCall(`${origin}/api/session`, tls.cert, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: TOKEN }),
		});
		assert.equal(signIn.status, 204);
		const cookie = String(signIn.headers["set-cookie"]);
		assert.match(cookie, /^__Host-linejs_session=[\w-]{20,};/);
		assert.match(cookie, /; Secure/);
		assert.match(cookie, /Path=\//);
		const session = cookie.split(";")[0]!;
		const state = await httpsCall(`${origin}/api/state`, tls.cert, {
			headers: { Cookie: session },
		});
		assert.equal(state.status, 200);
	} finally {
		await server.close();
	}
});

test("browser unlock: every session must send the profile passphrase first", async () => {
	const tried: string[] = [];
	const { session, server, origin } = await startServer({
		service: undefined,
		unlock: async (passphrase) => {
			tried.push(passphrase);
			if (passphrase !== "the right passphrase") {
				throw new CliError("PROFILE_LOCKED", "Wrong passphrase");
			}
			return session.service;
		},
	});
	const json = (body: unknown) => ({
		headers: { "Content-Type": "application/json" },
		body: new TextEncoder().encode(JSON.stringify(body)),
	});
	try {
		assert.equal(server.locked, true);
		const config = await jsonOf(await fetch(`${origin}/api/config`));
		assert.equal(config.unlock, "browser");

		const page = browserFetch(origin);
		const channel = new SecureChannel(await handshake(TOKEN, page.fetcher), page.fetcher);
		// The token alone opens nothing.
		assert.equal((await channel.request("GET", "/api/state")).status, 423);
		const cookie = { Cookie: page.jar.cookie };
		assert.equal((await fetch(`${origin}/api/session`, { headers: cookie })).status, 401);
		assert.equal((await fetch(`${origin}/api/events`, { headers: cookie })).status, 401);

		const wrong = await channel.request("POST", "/api/unlock", json({ passphrase: "nope nope" }));
		assert.equal(wrong.status, 403);
		assert.equal(server.locked, true);

		const right = await channel.request(
			"POST",
			"/api/unlock",
			json({ passphrase: "the right passphrase" }),
		);
		assert.equal(right.status, 204);
		assert.equal(server.locked, false);
		assert.ok(
			!new TextDecoder().decode(page.jar.lastRpcBody).includes("the right passphrase"),
			"the passphrase only crosses the wire sealed",
		);
		assert.equal((await channel.request("GET", "/api/state")).status, 200);
		assert.equal((await fetch(`${origin}/api/session`, { headers: cookie })).status, 204);

		// A second visit has the token but not the passphrase: still locked for it.
		const again = browserFetch(origin);
		const second = new SecureChannel(await handshake(TOKEN, again.fetcher), again.fetcher);
		assert.equal((await second.request("GET", "/api/state")).status, 423);

		// Bearer clients cannot skip the passphrase.
		assert.equal(
			(await fetch(`${origin}/api/state`, { headers: { Authorization: `Bearer ${TOKEN}` } }))
				.status,
			401,
		);

		// Wrong guesses are limited across sessions.
		for (let index = 0; index < 4; index += 1) {
			const guess = await second.request(
				"POST",
				"/api/unlock",
				json({ passphrase: `guess-${index}` }),
			);
			assert.equal(guess.status, 403);
		}
		const blocked = await second.request(
			"POST",
			"/api/unlock",
			json({ passphrase: "the right passphrase" }),
		);
		assert.equal(blocked.status, 429);
		assert.equal(tried.length, 6, "a blocked attempt never reaches the profile");
	} finally {
		await server.close();
	}
});

test("browser unlock needs app encryption", async () => {
	const session = createFakeSession();
	assert.throws(
		() =>
			new WebServer({
				unlock: async () => session.service,
				token: TOKEN,
				historySize: 20,
				assets: new Map(),
				appEncryption: false,
				version: "0.0.0",
			}),
		/needs app encryption/,
	);
});
