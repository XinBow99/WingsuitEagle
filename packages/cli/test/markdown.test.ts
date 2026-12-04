import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { hasMarkup, parseMarkdown, renderMarkdown, type Block } from "../web/markdown.js";

const { document } = new JSDOM("<!doctype html><body></body>").window;

/** Render Markdown into a detached element and return it. */
function render(text: string, hooks = {}) {
	const root = document.createElement("div");
	root.append(renderMarkdown(parseMarkdown(text), hooks, document));
	return root;
}

/** The plain-text view of inline content, for compact assertions. */
function inlineText(blocks: Block[]): string {
	return JSON.stringify(blocks);
}

test("plain chat text is not treated as Markdown", () => {
	for (const text of [
		"哈哈 https://example.com/a_b_c 好",
		"#hashtag is not a heading",
		"snake_case_name and file_name.txt",
		"價格 $5 or $10, NT$300",
		"2 * 3 * 4 = 24",
		"line one\nline two",
		"$$ never closed\nnext line",
		"[not a link] (here)",
	]) {
		assert.equal(hasMarkup(parseMarkdown(text)), false, text);
	}
});

test("HackMD block syntax", () => {
	const blocks = parseMarkdown(
		"## 會議記錄\n- [x] 買便當\n- [ ] 訂會議室\n\n> 引用\n\n---\n```js\nconsole.log(1)\n```",
	);
	assert.deepEqual(
		blocks.map((block) => block.type),
		["heading", "list", "quote", "hr", "code"],
	);
	assert.deepEqual(blocks[0], {
		type: "heading",
		level: 2,
		children: [{ type: "text", text: "會議記錄" }],
	});
	const list = blocks[1];
	assert.ok(list?.type === "list");
	assert.deepEqual(
		list.items.map((item) => item.task),
		[true, false],
	);
	assert.deepEqual(blocks[4], { type: "code", lang: "js", text: "console.log(1)" });
});

test("nested and ordered lists", () => {
	const [list] = parseMarkdown("3. three\n  - child\n4. four");
	assert.ok(list?.type === "list" && list.ordered);
	assert.equal(list.start, 3);
	assert.equal(list.items.length, 2);
	assert.deepEqual(
		list.items[0]?.blocks.map((block) => block.type),
		["paragraph", "list"],
	);
});

test("tables keep their alignment", () => {
	const [table] = parseMarkdown("| a | b | c |\n|:-|:-:|-:|\n| 1 | 2 | 3 |\n| 4 |");
	assert.ok(table?.type === "table");
	assert.deepEqual(table.align, ["left", "center", "right"]);
	assert.equal(table.rows.length, 2);
	assert.equal(table.rows[1]?.length, 3, "short rows are padded");
});

test("emphasis, code, math and escapes", () => {
	assert.equal(
		inlineText(parseMarkdown("***both*** ~~del~~ ==mark== `a*b*c` \\*not em\\*")),
		JSON.stringify([
			{
				type: "paragraph",
				children: [
					{
						type: "strong",
						children: [{ type: "em", children: [{ type: "text", text: "both" }] }],
					},
					{ type: "text", text: " " },
					{ type: "del", children: [{ type: "text", text: "del" }] },
					{ type: "text", text: " " },
					{ type: "mark", children: [{ type: "text", text: "mark" }] },
					{ type: "text", text: " " },
					{ type: "code", text: "a*b*c" },
					{ type: "text", text: " *not em*" },
				],
			},
		]),
	);
	assert.deepEqual(parseMarkdown("$5 and $x^2$"), [
		{
			type: "paragraph",
			children: [
				{ type: "text", text: "$5 and " },
				{ type: "math", text: "x^2" },
			],
		},
	]);
	assert.deepEqual(parseMarkdown("$$\n\\frac{a}{b}\n$$"), [{ type: "math", text: "\\frac{a}{b}" }]);
});

test("links are http(s) or mailto only, and images become links", () => {
	const [paragraph] = parseMarkdown(
		"[x](javascript:alert(1)) [ok](https://a.com 'title') ![pic](https://img.example/p.png) <me@x.com> [rel](/path)",
	);
	assert.ok(paragraph?.type === "paragraph");
	const links = paragraph.children.filter((inline) => inline.type === "link");
	assert.deepEqual(
		links.map((link) => link.type === "link" && link.href),
		["https://a.com/", "https://img.example/p.png", "mailto:me@x.com"],
	);
	const text = paragraph.children
		.filter((inline) => inline.type === "text")
		.map((inline) => inline.type === "text" && inline.text)
		.join("");
	assert.match(text, /\[x\]\(javascript:alert\(1\)\)/);
	assert.match(text, /\[rel\]\(\/path\)/);
});

test("rendering builds DOM without parsing HTML", () => {
	const root = render(
		'**<img src=x onerror="alert(1)">** [site](https://example.com) <script>alert(1)</script>\n\n| a |\n|--:|\n| 1 |',
	);
	assert.equal(root.querySelector("img, script, [onerror]"), null);
	assert.match(root.textContent ?? "", /<img src=x onerror="alert\(1\)">/);
	const link = root.querySelector("a");
	assert.equal(link?.getAttribute("href"), "https://example.com/");
	assert.equal(link?.getAttribute("rel"), "noopener noreferrer");
	assert.equal(link?.getAttribute("target"), "_blank");
	assert.equal(root.querySelector(".md-link-host")?.textContent, " (example.com)");
	assert.equal((root.querySelector("td") as HTMLElement | null)?.style.textAlign, "right");
});

test("rendering hands math and code to the hooks", () => {
	const math: Array<[string, boolean]> = [];
	const code: Array<[string, string]> = [];
	const root = render("inline $a+b$\n\n$$c$$\n\n```ts\nlet x = 1;\n```\n\n- [x] done", {
		math: (_node: HTMLElement, tex: string, display: boolean) => math.push([tex, display]),
		code: (_node: HTMLElement, text: string, lang: string) => code.push([text, lang]),
	});
	assert.deepEqual(math, [
		["a+b", false],
		["c", true],
	]);
	assert.deepEqual(code, [["let x = 1;", "ts"]]);
	assert.equal(root.querySelector(".md-copy")?.getAttribute("data-code"), "let x = 1;");
	const box = root.querySelector<HTMLInputElement>("li.md-task input");
	assert.ok(box?.checked && box.disabled);
	assert.equal(root.querySelector('[role="heading"]'), null);
	assert.equal(
		render("# Title").querySelector('[role="heading"]')?.getAttribute("aria-level"),
		"3",
	);
});

test("hostile input parses quickly", () => {
	const text = [
		"*a ".repeat(4000),
		"[".repeat(3000),
		"`".repeat(2000),
		"$a ".repeat(2000),
		"<".repeat(5000),
		"**a ".repeat(3000),
		"[x](".repeat(3000),
		"_a ".repeat(3000),
		"> ".repeat(3000),
		"- ".repeat(3000),
	].join("\n");
	const started = performance.now();
	parseMarkdown(text);
	assert.ok(performance.now() - started < 1000, "parsing took over a second");
});
