// Types for markdown.js, so the TypeScript tests can import the browser module.
export type Inline =
	| { type: "text"; text: string }
	| { type: "break" }
	| { type: "code"; text: string }
	| { type: "math"; text: string }
	| { type: "strong" | "em" | "del" | "mark"; children: Inline[] }
	| { type: "link"; href: string; children: Inline[]; bare: boolean };
export type Block =
	| { type: "paragraph"; children: Inline[] }
	| { type: "heading"; level: number; children: Inline[] }
	| { type: "code"; lang: string; text: string }
	| { type: "math"; text: string }
	| { type: "quote"; blocks: Block[] }
	| { type: "list"; ordered: boolean; start: number; items: ListItem[] }
	| { type: "hr" }
	| {
			type: "table";
			align: Array<"left" | "center" | "right" | "">;
			head: Inline[][];
			rows: Inline[][][];
	  };
export interface ListItem {
	task: boolean | null;
	blocks: Block[];
}
export interface RenderHooks {
	math?: (node: HTMLElement, tex: string, display: boolean) => void;
	code?: (node: HTMLElement, code: string, lang: string) => void;
}
export declare function parseMarkdown(text: string): Block[];
export declare function parseInlines(text: string, depth: number, inLink?: boolean): Inline[];
export declare function hasMarkup(blocks: Block[]): boolean;
export declare function renderMarkdown(
	blocks: Block[],
	hooks?: RenderHooks,
	doc?: Document,
): DocumentFragment;
