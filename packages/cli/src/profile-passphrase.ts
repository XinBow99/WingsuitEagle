import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CommandContext } from "./context.ts";
import { CliError, UsageError } from "./errors.ts";
import { checkPassphrase, MIN_PASSPHRASE_LENGTH } from "./profile-crypto.ts";
import { ProfileStore } from "./profile-store.ts";
import { promptSecret } from "./prompt.ts";

export const PASSPHRASE_ENV = "LINEJS_PROFILE_PASSPHRASE";
export const PASSPHRASE_FILE_ENV = "LINEJS_PROFILE_PASSPHRASE_FILE";

const PROMPT_ATTEMPTS = 3;

/** Read a passphrase file; a single trailing newline is not part of it. */
export async function readPassphraseFile(path: string, cwd: string): Promise<string> {
	let text: string;
	try {
		text = await readFile(resolve(cwd, path), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EISDIR") {
			throw new UsageError(`The passphrase file is a directory: ${path}`, {
				hint: "Docker creates an empty directory when a mounted file does not exist yet. Remove that directory on the host, write the passphrase file, and start the container again.",
			});
		}
		throw new UsageError(
			`Cannot read the passphrase file ${path}: ${(error as Error).message ?? String(error)}`,
		);
	}
	// PowerShell 5.1 and some editors add a byte order mark; it is never part of the passphrase.
	const value = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r?\n$/, "");
	if (!value) throw new UsageError(`The passphrase file is empty: ${path}`);
	return value;
}

/**
 * A passphrase given without a prompt: --passphrase-file, then
 * LINEJS_PROFILE_PASSPHRASE_FILE, then LINEJS_PROFILE_PASSPHRASE.
 */
export async function configuredPassphrase(context: CommandContext): Promise<string | undefined> {
	const { env, cwd } = context.settings;
	const file = context.settings.passphraseFile ?? (env[PASSPHRASE_FILE_ENV]?.trim() || undefined);
	if (file) return await readPassphraseFile(file, cwd);
	return env[PASSPHRASE_ENV] || undefined;
}

/**
 * Open the active profile. An encrypted one is unlocked with `passphrase`
 * when given (nothing else is tried), else with the configured passphrase,
 * else by asking in a terminal (three tries).
 */
export async function openProfileStore(
	context: CommandContext,
	options: { create?: boolean; passphrase?: string } = {},
): Promise<ProfileStore> {
	const { passphrase: given, ...open } = options;
	if (given !== undefined) {
		return await ProfileStore.open(context.settings.profile.path, {
			...open,
			name: context.settings.profile.name,
			passphrase: async () => given,
		});
	}
	let prompted = 0;
	for (;;) {
		try {
			return await ProfileStore.open(context.settings.profile.path, {
				...open,
				name: context.settings.profile.name,
				async passphrase(profile) {
					const given = await configuredPassphrase(context);
					if (given) return given;
					if (!context.interactive) return undefined;
					prompted += 1;
					return await promptSecret(`Passphrase for profile ${profile.name}: `, context);
				},
			});
		} catch (error) {
			const retry =
				error instanceof CliError &&
				error.code === "PROFILE_LOCKED" &&
				prompted > 0 &&
				prompted < PROMPT_ATTEMPTS;
			if (!retry) throw error;
			context.output.writeErrLine("Wrong passphrase, try again.");
		}
	}
}

/**
 * A passphrase for encrypting a profile: from `file`, the configured sources
 * (unless `configured` is false) or a terminal prompt asked twice. Undefined
 * when none can be had without a terminal.
 */
export async function newPassphrase(
	context: CommandContext,
	options: { file?: string; configured?: boolean } = {},
): Promise<string | undefined> {
	const given = options.file
		? await readPassphraseFile(options.file, context.settings.cwd)
		: options.configured === false
			? undefined
			: await configuredPassphrase(context);
	if (given) {
		checkPassphrase(given);
		return given;
	}
	if (!context.interactive) return undefined;
	for (let attempt = 0; attempt < PROMPT_ATTEMPTS; attempt += 1) {
		const first = await promptSecret(
			`New profile passphrase (at least ${MIN_PASSPHRASE_LENGTH} characters): `,
			context,
		);
		try {
			checkPassphrase(first);
		} catch (error) {
			context.output.writeErrLine((error as Error).message);
			continue;
		}
		if ((await promptSecret("Repeat the passphrase: ", context)) === first) return first;
		context.output.writeErrLine("The passphrases do not match.");
	}
	throw new CliError("CANCELED", "No passphrase was set");
}

export function passphraseRequired(action: string, extraHint = ""): CliError {
	return new CliError("PASSPHRASE_REQUIRED", `A passphrase is needed to ${action}`, {
		details: {
			hint: `Pass --passphrase-file <file>, set ${PASSPHRASE_FILE_ENV} or ${PASSPHRASE_ENV}, or run in a terminal to be asked.${extraHint ? ` ${extraHint}` : ""}`,
		},
	});
}
