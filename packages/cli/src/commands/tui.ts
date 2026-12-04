import type { CommandSpec } from "../command.ts";
import { UsageError } from "../errors.ts";
import { withClient } from "../session.ts";
import { LineApp, type TuiIo } from "../tui/line-app.ts";
import { ScreenApp } from "../tui/screen-app.ts";
import { ChatService } from "../tui/service.ts";
import { VERSION } from "../version.ts";

const tuiCommand: CommandSpec = {
	name: "tui",
	summary: "Interactive LINE client in the terminal (k9s-style full screen).",
	description:
		"In a terminal this opens a full-screen client: a chats table you browse with j/k or the arrow keys, Enter to open a chat, i to write, : for commands, / to filter, and ? for every key. Incoming messages arrive live. When stdin is not a terminal (pipes, scripts) or with --plain it falls back to a line-by-line prompt with /slash commands.",
	category: "Interactive",
	options: [
		{
			name: "square",
			type: "boolean",
			description: "Also load OpenChat rooms and receive their messages.",
		},
		{
			name: "open",
			type: "string",
			valueName: "chat",
			description: "Open this chat (MID or name) on start.",
		},
		{
			name: "history",
			type: "number",
			valueName: "n",
			description: "Messages loaded when a chat is opened (default 50, max 200).",
		},
		{
			name: "plain",
			type: "boolean",
			description: "Use the line-by-line prompt instead of the full-screen interface.",
		},
		{
			name: "e2ee",
			type: "boolean",
			description:
				"Send talk messages with end-to-end encryption (default). Use --no-e2ee to disable.",
		},
	],
	examples: [
		"line tui",
		"line tui --square",
		"line tui --open 'Family' --history 100",
		"printf '/open Family\\nhello\\n' | line tui",
	],
	auth: true,
	longRunning: true,
	mcp: false,
	silent: true,
	async run(context) {
		if (context.json) {
			throw new UsageError("`line tui` is interactive and has no JSON mode.", {
				hint: "Use `line listen --json` for a machine-readable event stream.",
			});
		}
		const historySize = context.getNumber("history") ?? 50;
		if (!Number.isInteger(historySize) || historySize <= 0 || historySize > 200) {
			throw new UsageError("--history must be an integer from 1 to 200");
		}
		const io: TuiIo = {
			input: process.stdin,
			output: process.stdout,
			terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
		};
		return await withClient(context, async (session) => {
			const service = new ChatService(session, {
				square: context.getBool("square", false),
				e2ee: context.getBool("e2ee", true),
				cwd: context.settings.cwd,
			});
			const open = context.getString("open");
			if (io.terminal && !context.getBool("plain")) {
				await new ScreenApp(
					service,
					{
						historySize,
						open,
						color: context.output.color,
						signal: context.signal,
						profile: context.settings.profile.name,
						device: session.store.data.device ?? "",
						version: VERSION,
					},
					io,
				).run();
			} else {
				await new LineApp(
					service,
					{
						historySize,
						open,
						style: (style, text) => context.output.style(style, text),
						signal: context.signal,
					},
					io,
				).run();
			}
			return { ok: true };
		});
	},
};

export const tuiCommands: CommandSpec[] = [tuiCommand];
