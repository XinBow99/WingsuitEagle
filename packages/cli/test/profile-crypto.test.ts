import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { ENCRYPTED_PROFILE_FORMAT, type ScryptParams } from "../src/profile-crypto.ts";
import { listProfiles, ProfileStore } from "../src/profile-store.ts";

/** Cheap parameters for the store tests; the CLI tests use the real default. */
const FAST: ScryptParams = { N: 2 ** 10, r: 8, p: 1 };
const PASSPHRASE = "correct horse battery";
const BOM = String.fromCharCode(0xfeff);

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "linejs-cli-crypto-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function encryptedProfile(path: string): Promise<void> {
	const store = await ProfileStore.open(path, { create: true, name: "default" });
	await store.useEncryption(PASSPHRASE, FAST);
	await store.setAuthToken("secret-auth-token");
	await store.setStorage("e2eeKeys:1", '{"privKey":"secret-private-key"}');
	await store.setAccount({ mid: "u0123456789abcdef", displayName: "Private Name" });
	await store.flush();
}

const passphrase = (value: string | undefined) => async () => value;

async function run(args: string[], dir: string, env: Record<string, string> = {}) {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const result = await runCli(args, {
		stdout: (chunk) => stdout.push(chunk),
		stderr: (chunk) => stderr.push(chunk),
		interactive: false,
		color: false,
		handleSignals: false,
		env: { PATH: process.env.PATH ?? "", LINEJS_HOME: dir, ...env },
		cwd: dir,
	});
	return { ...result, stdout: stdout.join(""), stderr: stderr.join("") };
}

test("an encrypted profile keeps nothing but its name in the clear", async () => {
	await withDir(async (dir) => {
		const path = join(dir, "default.json");
		await encryptedProfile(path);

		const text = await readFile(path, "utf8");
		for (const secret of ["secret-auth-token", "secret-private-key", "u0123456789abcdef"]) {
			assert.ok(!text.includes(secret), `${secret} is visible in the file`);
		}
		assert.ok(!text.includes("Private Name"));
		const file = JSON.parse(text);
		assert.equal(file.format, ENCRYPTED_PROFILE_FORMAT);
		assert.equal(file.name, "default");

		const store = await ProfileStore.open(path, { passphrase: passphrase(PASSPHRASE) });
		assert.equal(store.encrypted, true);
		assert.equal(store.authToken, "secret-auth-token");
		assert.equal(store.getStorage("e2eeKeys:1"), '{"privKey":"secret-private-key"}');
		assert.equal(store.summary().mid, "u0123456789abcdef");
		assert.equal(store.summary().encrypted, true);

		// Every save re-encrypts with a fresh IV.
		await store.setStorage("reqseq", "1");
		await store.flush();
		assert.notEqual(JSON.parse(await readFile(path, "utf8")).data, file.data);
	});
});

test("a missing or wrong passphrase leaves the profile locked", async () => {
	await withDir(async (dir) => {
		const path = join(dir, "default.json");
		await encryptedProfile(path);
		await assert.rejects(ProfileStore.open(path), { code: "PROFILE_LOCKED" });
		await assert.rejects(ProfileStore.open(path, { passphrase: passphrase(undefined) }), {
			code: "PROFILE_LOCKED",
		});
		await assert.rejects(ProfileStore.open(path, { passphrase: passphrase("not the one!") }), {
			code: "PROFILE_LOCKED",
			message: /Wrong passphrase/,
		});
	});
});

test("tampering with the data, the name or the parameters is detected", async () => {
	await withDir(async (dir) => {
		const path = join(dir, "default.json");
		await encryptedProfile(path);
		const original = JSON.parse(await readFile(path, "utf8"));
		const open = () => ProfileStore.open(path, { passphrase: passphrase(PASSPHRASE) });

		const data = Buffer.from(original.data, "base64");
		data[20] = (data[20] ?? 0) ^ 1;
		await writeFile(path, JSON.stringify({ ...original, data: data.toString("base64") }));
		await assert.rejects(open(), { code: "PROFILE_INVALID" });

		// The name is bound to both the wrapped key and the data.
		await writeFile(path, JSON.stringify({ ...original, name: "work" }));
		await assert.rejects(open(), { code: "PROFILE_LOCKED" });

		// Parameters that would need gigabytes are refused before deriving anything.
		await writeFile(path, JSON.stringify({ ...original, kdf: { ...original.kdf, N: 2 ** 24 } }));
		await assert.rejects(open(), { code: "PROFILE_INVALID", message: /parameters/ });
		await writeFile(path, JSON.stringify({ ...original, kdf: { ...original.kdf, N: 1000 } }));
		await assert.rejects(open(), { code: "PROFILE_INVALID" });

		await writeFile(path, JSON.stringify(original));
		assert.equal((await open()).authToken, "secret-auth-token");
	});
});

test("changing the passphrase keeps the data and retires the old one", async () => {
	await withDir(async (dir) => {
		const path = join(dir, "default.json");
		await encryptedProfile(path);
		const store = await ProfileStore.open(path, { passphrase: passphrase(PASSPHRASE) });
		await store.useEncryption("a brand new passphrase", FAST);
		await store.save();
		await store.flush();

		await assert.rejects(ProfileStore.open(path, { passphrase: passphrase(PASSPHRASE) }), {
			code: "PROFILE_LOCKED",
		});
		const reopened = await ProfileStore.open(path, {
			passphrase: passphrase("a brand new passphrase"),
		});
		assert.equal(reopened.authToken, "secret-auth-token");

		reopened.disableEncryption();
		await reopened.save();
		await reopened.flush();
		const plain = JSON.parse(await readFile(path, "utf8"));
		assert.equal(plain.authToken, "secret-auth-token");
		assert.equal((await ProfileStore.open(path)).encrypted, false);
	});
});

test("short passphrases are refused", async () => {
	await withDir(async (dir) => {
		const store = await ProfileStore.open(join(dir, "default.json"), { create: true });
		await assert.rejects(store.useEncryption("short", FAST), /at least 8 characters/);
		assert.equal(store.encrypted, false);
	});
});

test("listing profiles never asks for a passphrase", async () => {
	await withDir(async (dir) => {
		await encryptedProfile(join(dir, "default.json"));
		const { profiles } = await listProfiles({ LINEJS_HOME: dir } as NodeJS.ProcessEnv);
		assert.equal(profiles.length, 1);
		assert.equal(profiles[0]?.locked, true);
		assert.equal(profiles[0]?.encrypted, true);
		assert.equal(profiles[0]?.mid, undefined);
	});
});

test("the CLI encrypts, unlocks from a file or the environment, and deletes without the passphrase", async () => {
	await withDir(async (dir) => {
		const path = join(dir, "default.json");
		const plain = await ProfileStore.open(path, { create: true, name: "default" });
		await plain.setAuthToken("fake-token-without-network");
		await plain.setCachedProfile({ mid: "ucached", displayName: "Cached User" });
		await plain.flush();

		const secretFile = join(dir, "passphrase.txt");
		// As PowerShell 5.1 writes it: a BOM and CRLF, neither part of the passphrase.
		await writeFile(secretFile, `${BOM}${PASSPHRASE}\r\n`);

		const encrypted = await run(
			["auth", "encrypt", "--passphrase-file", secretFile, "--json"],
			dir,
		);
		assert.equal(encrypted.exitCode, 0, encrypted.stderr);
		assert.ok(!(await readFile(path, "utf8")).includes("fake-token-without-network"));

		const locked = await run(["auth", "status", "--json"], dir);
		assert.notEqual(locked.exitCode, 0);
		assert.equal(JSON.parse(locked.stderr).error.code, "PROFILE_LOCKED");

		const status = await run(["auth", "status", "--json"], dir, {
			LINEJS_PROFILE_PASSPHRASE_FILE: secretFile,
		});
		assert.equal(status.exitCode, 0, status.stderr);
		assert.equal(JSON.parse(status.stdout).encrypted, true);

		// A command that connects (from the cached profile, without the network).
		const profile = await run(["profile", "get", "--json"], dir, {
			LINEJS_PROFILE_PASSPHRASE: PASSPHRASE,
		});
		assert.equal(profile.exitCode, 0, profile.stderr);
		assert.equal(JSON.parse(profile.stdout).mid, "ucached");

		const wrong = await run(["auth", "token", "--json"], dir, {
			LINEJS_PROFILE_PASSPHRASE: "not the right one",
		});
		assert.equal(JSON.parse(wrong.stderr).error.code, "PROFILE_LOCKED");

		const copy = join(dir, "backup.json");
		const exported = await run(
			["auth", "decrypt", "--out", copy, "--passphrase-file", secretFile, "--json"],
			dir,
		);
		assert.equal(exported.exitCode, 0, exported.stderr);
		assert.equal(JSON.parse(await readFile(copy, "utf8")).authToken, "fake-token-without-network");
		assert.equal(JSON.parse(await readFile(path, "utf8")).format, ENCRYPTED_PROFILE_FORMAT);

		const listed = await run(["auth", "profiles", "--json"], dir);
		const entry = JSON.parse(listed.stdout).profiles.find(
			(item: { file: string }) => item.file === "default.json",
		);
		assert.equal(entry.locked, true);

		const removed = await run(["auth", "logout", "--yes", "--json"], dir);
		assert.equal(removed.exitCode, 0, removed.stderr);
		await assert.rejects(readFile(path), { code: "ENOENT" });
	});
});

test("login asks for the passphrase before it contacts LINE", async () => {
	await withDir(async (dir) => {
		const result = await run(["auth", "login", "--token", "x", "--json"], dir);
		assert.notEqual(result.exitCode, 0);
		const error = JSON.parse(result.stderr).error;
		assert.equal(error.code, "PASSPHRASE_REQUIRED");
		assert.match(error.details.hint, /--no-encrypt/);
		await assert.rejects(readFile(join(dir, "default.json")), { code: "ENOENT" });
	});
});

test("a passphrase file that Docker turned into a directory gets a clear hint", async () => {
	await withDir(async (dir) => {
		await encryptedProfile(join(dir, "default.json"));
		await mkdir(join(dir, "profile-passphrase"));
		const result = await run(["auth", "status", "--json"], dir, {
			LINEJS_PROFILE_PASSPHRASE_FILE: join(dir, "profile-passphrase"),
		});
		assert.notEqual(result.exitCode, 0);
		const error = JSON.parse(result.stderr).error;
		assert.match(error.message, /is a directory/);
		assert.match(error.details.hint, /Docker creates an empty directory/);
	});
});
