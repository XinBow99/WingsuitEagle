// jsdom ships no types; the tests only need a window to render into.
declare module "jsdom" {
	export class JSDOM {
		constructor(html?: string);
		readonly window: Window & typeof globalThis;
	}
}
