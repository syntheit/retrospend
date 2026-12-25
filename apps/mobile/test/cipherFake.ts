/// <reference types="node" />
import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { StoreDeps } from "../src/data/device-store";
import type { SqlDriver, SqlValue } from "../src/data/engine-db/driver";
import type { SecretStore } from "../src/data/engine-db/secrets";
import { nodeDriver } from "./nodeSqlite";

// SQLCipher in a test: node:sqlite has no cipher, so this fake gives each file
// the key it was first used with and fails any other key at the first read, the
// way SQLCipher does (SQLITE_NOTADB). It also keeps the statements each
// connection saw, so a test can check that the key came first.

const NOT_A_DATABASE = () =>
	Object.assign(new Error("file is not a database"), { errcode: 26 });

export interface SecretsFake extends SecretStore {
	values: Map<string, string>;
	/** Make the next writes or reads fail, as a keystore that is gone would. */
	failing: { get?: boolean; set?: boolean; delete?: boolean };
}

export function secretsFake(): SecretsFake {
	const values = new Map<string, string>();
	const failing: SecretsFake["failing"] = {};
	return {
		values,
		failing,
		get: async (name) => {
			if (failing.get) throw new Error("keystore");
			return values.get(name) ?? null;
		},
		set: async (name, value) => {
			if (failing.set) throw new Error("keystore");
			values.set(name, value);
		},
		delete: async (name) => {
			if (failing.delete) throw new Error("keystore");
			values.delete(name);
		},
	};
}

/** `error`: reading or changing the row fails. `cut`: a read answers without the value's end and no error, as SQLCipher 4.17 does for the last page of a long value. `stuck`: it reads, but changing or deleting it fails. The connection is dead after any of them. */
export type Damage = "error" | "cut" | "stuck";

export interface CipherFake {
	deps: StoreDeps;
	secrets: SecretsFake;
	logs: { what: string; code?: string }[];
	/** Each connection's statements, in order. */
	statements: string[][];
	/** The key each file in the folder was made with. */
	files: Map<string, string>;
	/** How many times the random source was asked. */
	draws: () => number;
	/** What the random source returns next; the default counts up from 1. */
	nextBytes: { current: (() => Uint8Array) | null };
	/** Puts the row of this key in the file's `storage` table on a page that no longer decrypts. */
	damage(name: string, key: string, how?: Damage): void;
	/** A file made under a key nobody has. */
	plantForeignFile(name: string): void;
}

const cutIf = <T>(cut: boolean, rows: T[]): T[] =>
	cut
		? rows.map((row) => {
				const { value } = row as { value?: unknown };
				return { ...row, value: String(value).slice(0, -10) };
			})
		: rows;

export function cipherFake(
	dir: string,
	options: { cipher?: boolean } = {},
): CipherFake {
	const cipher = options.cipher ?? true;
	const secrets = secretsFake();
	const files = new Map<string, string>();
	const statements: string[][] = [];
	const logs: CipherFake["logs"] = [];
	const nextBytes: CipherFake["nextBytes"] = { current: null };
	const damaged = new Map<string, Damage>();
	let draws = 0;

	const remove = (name: string) => {
		const had = existsSync(join(dir, name));
		files.delete(name);
		// Its damaged pages go with it.
		for (const row of [...damaged.keys()])
			if (row.startsWith(`${name}\0`)) damaged.delete(row);
		for (const suffix of ["", "-journal", "-wal", "-shm"])
			rmSync(join(dir, name + suffix), { force: true });
		return had;
	};

	const rename = (name: string, to: string) => {
		for (const suffix of ["-journal", "-wal", ""])
			if (existsSync(join(dir, name + suffix)))
				renameSync(join(dir, name + suffix), join(dir, to + suffix));
		files.set(to, files.get(name) ?? "");
		files.delete(name);
	};

	function openFile(name: string): SqlDriver {
		const inner = nodeDriver(join(dir, name));
		const seen: string[] = [];
		statements.push(seen);
		let key: string | null = null;
		let checked = false;
		let dead = false;
		/** SQLCipher at a page it cannot decrypt: the first error is one thing, and every later statement fails. */
		const touch = (sql: string, params?: readonly SqlValue[]): boolean => {
			if (dead) throw NOT_A_DATABASE();
			const hit = [...damaged].find(([row]) => {
				const [at, storedKey] = row.split("\0");
				if (
					at !== name ||
					!/value FROM storage|(INTO|DELETE FROM|UPDATE) storage/.test(sql)
				)
					return false;
				// A statement for one key touches its row only, one for a range of keys
				// the rows in it; one with no key reads them all.
				const [from, to] = (params ?? []) as string[];
				if (/key >= \? AND key < \?/.test(sql)) {
					if (
						!(
							String(storedKey) >= String(from) &&
							String(storedKey) < String(to)
						)
					)
						return false;
				} else if (params?.length && from !== storedKey) return false;
				return (
					inner.all(
						"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'storage'",
					).length > 0 &&
					inner.all("SELECT 1 FROM storage WHERE key = ?", [storedKey ?? ""])
						.length > 0
				);
			});
			if (!hit || (hit[1] === "stuck" && /^SELECT/.test(sql))) return false;
			dead = true;
			if (hit[1] === "cut" && /^(SELECT|UPDATE)/.test(sql)) return true;
			throw /^SELECT/.test(sql)
				? Object.assign(new Error("database disk image is malformed"), {
						errcode: 11,
					})
				: Object.assign(new Error("SQL logic error"), { errcode: 1 });
		};
		const guard = () => {
			if (checked) return;
			checked = true;
			const made = files.get(name);
			const using = key ?? "plaintext";
			if (made === undefined) files.set(name, using);
			else if (made !== using) throw NOT_A_DATABASE();
		};
		const record = (sql: string) =>
			seen.push(sql.replace(/x'[0-9a-f]+'/, "x'<key>'"));
		return {
			...inner,
			exec: (sql) => {
				record(sql);
				const match = /^PRAGMA key = "x'([0-9a-f]+)'"$/.exec(sql);
				if (match) {
					key = match[1] ?? null;
					return;
				}
				guard();
				touch(sql);
				inner.exec(sql);
			},
			all: <T extends object>(sql: string, params?: readonly SqlValue[]) => {
				record(sql);
				if (sql === "PRAGMA cipher_version")
					return (cipher ? [{ cipher_version: "4.5.7" }] : []) as T[];
				guard();
				// It reads every page, so it finds the ones that no longer decrypt.
				if (sql === "PRAGMA quick_check" && !dead)
					for (const [row] of damaged)
						if (row.startsWith(`${name}\0`))
							return [{ quick_check: "a page is damaged" }] as T[];
				return cutIf(touch(sql, params), inner.all<T>(sql, params));
			},
			run: (sql, params) => {
				record(sql);
				guard();
				touch(sql, params);
				inner.run(sql, params);
			},
			runAsync: async (sql, params) => {
				record(sql);
				guard();
				touch(sql, params);
				inner.run(sql, params);
			},
			allAsync: async <T extends object>(
				sql: string,
				params?: readonly SqlValue[],
			) => {
				record(sql);
				guard();
				const cut = touch(sql, params);
				// Compared without its end, the value is not the one asked for.
				if (cut && sql.startsWith("UPDATE")) return [];
				return cutIf(cut, inner.all<T>(sql, params));
			},
			runMany: (sql, lists) => {
				record(sql);
				guard();
				for (const params of lists) touch(sql, params);
				inner.runMany(sql, lists);
			},
			transaction: (fn) => {
				guard();
				return inner.transaction(fn);
			},
		};
	}

	return {
		secrets,
		logs,
		statements,
		files,
		nextBytes,
		draws: () => draws,
		damage: (name, key, how = "error") => damaged.set(`${name}\0${key}`, how),
		plantForeignFile: (name) => {
			const driver = nodeDriver(join(dir, name));
			driver.exec("CREATE TABLE leftover (x)");
			driver.close();
			files.set(name, "someone else's key");
		},
		deps: {
			secrets,
			random: async (count) => {
				draws += 1;
				if (nextBytes.current) return nextBytes.current();
				return Uint8Array.from(
					{ length: count },
					(_, i) => ((draws + i) % 255) + 1,
				);
			},
			openFile,
			listFiles: () => readdirSync(dir),
			deleteFile: remove,
			renameFile: rename,
			log: (what, code) => logs.push({ what, ...(code ? { code } : {}) }),
		},
	};
}
