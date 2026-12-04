/**
 * Terminal text helpers: display width (CJK and emoji take two columns),
 * width-aware truncation/padding/wrapping, and sanitizing of untrusted text.
 */

// oxlint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_PATTERN, "");
}

/**
 * Make text received from LINE safe to draw: drop escape sequences and
 * control characters (a message must not be able to move the cursor or
 * change terminal state) and turn tabs into spaces. Newlines are kept.
 */
export function sanitize(text: string): string {
	return (
		stripAnsi(text)
			.replace(/\r\n?/g, "\n")
			.replace(/\t/g, "  ")
			// oxlint-disable-next-line no-control-regex
			.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
	);
}

function isZeroWidth(code: number): boolean {
	return (
		(code >= 0x0300 && code <= 0x036f) ||
		(code >= 0x0483 && code <= 0x0489) ||
		(code >= 0x0591 && code <= 0x05bd) ||
		(code >= 0x0610 && code <= 0x061a) ||
		(code >= 0x064b && code <= 0x065f) ||
		(code >= 0x200b && code <= 0x200f) ||
		(code >= 0x2028 && code <= 0x202e) ||
		(code >= 0x2060 && code <= 0x2064) ||
		(code >= 0x20d0 && code <= 0x20ff) ||
		(code >= 0xfe00 && code <= 0xfe0f) ||
		(code >= 0xfe20 && code <= 0xfe2f) ||
		code === 0xfeff ||
		(code >= 0x1f3fb && code <= 0x1f3ff) ||
		(code >= 0xe0000 && code <= 0xe007f)
	);
}

function isWide(code: number): boolean {
	return (
		(code >= 0x1100 && code <= 0x115f) ||
		(code >= 0x231a && code <= 0x231b) ||
		(code >= 0x23e9 && code <= 0x23ec) ||
		(code >= 0x25fd && code <= 0x25fe) ||
		(code >= 0x2614 && code <= 0x2615) ||
		(code >= 0x2648 && code <= 0x2653) ||
		(code >= 0x26aa && code <= 0x26ab) ||
		(code >= 0x26bd && code <= 0x26be) ||
		(code >= 0x26c4 && code <= 0x26c5) ||
		code === 0x26a1 ||
		code === 0x26ce ||
		code === 0x26d4 ||
		code === 0x26ea ||
		(code >= 0x26f2 && code <= 0x26f5) ||
		code === 0x26fa ||
		code === 0x26fd ||
		code === 0x2705 ||
		(code >= 0x270a && code <= 0x270b) ||
		code === 0x2728 ||
		code === 0x274c ||
		code === 0x274e ||
		(code >= 0x2753 && code <= 0x2755) ||
		code === 0x2757 ||
		(code >= 0x2795 && code <= 0x2797) ||
		code === 0x27b0 ||
		code === 0x27bf ||
		(code >= 0x2b1b && code <= 0x2b1c) ||
		code === 0x2b50 ||
		code === 0x2b55 ||
		(code >= 0x2e80 && code <= 0x303e) ||
		(code >= 0x3041 && code <= 0x33ff) ||
		(code >= 0x3400 && code <= 0x4dbf) ||
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0xa000 && code <= 0xa4cf) ||
		(code >= 0xa960 && code <= 0xa97f) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe10 && code <= 0xfe19) ||
		(code >= 0xfe30 && code <= 0xfe6f) ||
		(code >= 0xff00 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x16fe0 && code <= 0x18aff) ||
		(code >= 0x1b000 && code <= 0x1b2ff) ||
		code === 0x1f004 ||
		code === 0x1f0cf ||
		code === 0x1f18e ||
		(code >= 0x1f191 && code <= 0x1f19a) ||
		(code >= 0x1f200 && code <= 0x1f251) ||
		(code >= 0x1f300 && code <= 0x1f320) ||
		(code >= 0x1f32d && code <= 0x1f335) ||
		(code >= 0x1f337 && code <= 0x1f37c) ||
		(code >= 0x1f37e && code <= 0x1f393) ||
		(code >= 0x1f3a0 && code <= 0x1f3ca) ||
		(code >= 0x1f3cf && code <= 0x1f3d3) ||
		(code >= 0x1f3e0 && code <= 0x1f3f0) ||
		code === 0x1f3f4 ||
		(code >= 0x1f3f8 && code <= 0x1f43e) ||
		code === 0x1f440 ||
		(code >= 0x1f442 && code <= 0x1f4fc) ||
		(code >= 0x1f4ff && code <= 0x1f53d) ||
		(code >= 0x1f54b && code <= 0x1f54e) ||
		(code >= 0x1f550 && code <= 0x1f567) ||
		code === 0x1f57a ||
		(code >= 0x1f595 && code <= 0x1f596) ||
		code === 0x1f5a4 ||
		(code >= 0x1f5fb && code <= 0x1f64f) ||
		(code >= 0x1f680 && code <= 0x1f6c5) ||
		code === 0x1f6cc ||
		(code >= 0x1f6d0 && code <= 0x1f6d2) ||
		(code >= 0x1f6d5 && code <= 0x1f6d7) ||
		(code >= 0x1f6dc && code <= 0x1f6df) ||
		(code >= 0x1f6eb && code <= 0x1f6ec) ||
		(code >= 0x1f6f4 && code <= 0x1f6fc) ||
		(code >= 0x1f7e0 && code <= 0x1f7eb) ||
		code === 0x1f7f0 ||
		(code >= 0x1f90c && code <= 0x1f93a) ||
		(code >= 0x1f93c && code <= 0x1f945) ||
		(code >= 0x1f947 && code <= 0x1f9ff) ||
		(code >= 0x1fa70 && code <= 0x1faff) ||
		(code >= 0x20000 && code <= 0x2fffd) ||
		(code >= 0x30000 && code <= 0x3fffd)
	);
}

/** Columns one code point occupies in a terminal. */
export function charWidth(char: string): number {
	const code = char.codePointAt(0) ?? 0;
	if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0;
	if (code < 0x300) return 1;
	if (isZeroWidth(code) || code === 0x200d) return 0;
	return isWide(code) ? 2 : 1;
}

/** Display width of text (ANSI escapes are ignored). */
export function textWidth(text: string): number {
	let width = 0;
	for (const char of stripAnsi(text)) width += charWidth(char);
	return width;
}

/** Cut plain text to at most `width` columns, ending with `…` when cut. */
export function truncateWidth(text: string, width: number, ellipsis = "…"): string {
	if (width <= 0) return "";
	if (textWidth(text) <= width) return text;
	const limit = width - textWidth(ellipsis);
	let out = "";
	let used = 0;
	for (const char of text) {
		const w = charWidth(char);
		if (used + w > limit) break;
		out += char;
		used += w;
	}
	return limit < 0 ? "" : out + ellipsis;
}

/** Truncate and pad plain text to exactly `width` columns. */
export function fitWidth(text: string, width: number, align: "left" | "right" = "left"): string {
	const cut = truncateWidth(text, width);
	const gap = " ".repeat(Math.max(0, width - textWidth(cut)));
	return align === "right" ? gap + cut : cut + gap;
}

/**
 * Wrap plain text to lines of at most `width` columns. Breaks at spaces when
 * possible and anywhere otherwise (CJK text has no spaces). Newlines are kept.
 */
export function wrapWidth(text: string, width: number): string[] {
	const size = Math.max(1, width);
	const lines: string[] = [];
	for (const paragraph of text.split("\n")) {
		let line = "";
		let used = 0;
		let lastSpace = -1;
		for (const char of paragraph) {
			const w = charWidth(char);
			if (used + w > size) {
				if (char === " ") {
					lines.push(line);
					line = "";
					used = 0;
					lastSpace = -1;
					continue;
				}
				if (lastSpace > 0) {
					lines.push(line.slice(0, lastSpace));
					line = line.slice(lastSpace + 1);
					used = textWidth(line);
				} else {
					lines.push(line);
					line = "";
					used = 0;
				}
				lastSpace = -1;
			}
			if (char === " ") lastSpace = line.length;
			line += char;
			used += w;
		}
		lines.push(line);
	}
	return lines;
}
