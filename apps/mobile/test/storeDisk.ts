/// <reference types="node" />
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	accountFile,
	accountKeyName,
	createPhoneStore,
	type PhoneStore,
	type StoreDeps,
	type StoreLoss,
} from "../src/data/device-store";
import type { AccountStore } from "../src/data/store";
import type { CipherFake } from "./cipherFake";
import { nodeDriver } from "./nodeSqlite";

// The phone's store over the fake disk (cipherFake.ts), and what is in its
// files read past the cipher, whatever the app can still open.

/** One JS context of the app over whatever the disk and the keystore hold. */
export const startStore = (
	phone: { deps: StoreDeps },
	report: (loss: StoreLoss) => void = () => undefined,
	allowPlain = false,
	missingIsGone = true,
): PhoneStore =>
	createPhoneStore(phone.deps, { allowPlain, missingIsGone, report });

/** The account's store in a new JS context, made when the phone has none. */
export const startAccount = (
	phone: { deps: StoreDeps },
	scope: string,
): Promise<AccountStore> => startStore(phone).createAccount(scope);

/** The name of the account's file under the key it has now. */
export const fileOf = (
	phone: CipherFake,
	scope: string,
	kind: "queue" | "cache" = "queue",
): string =>
	accountFile(
		scope,
		phone.secrets.values.get(accountKeyName(scope)) ?? "",
		kind,
	);

/** The keys of the rows in a file. */
export function rowsIn(dir: string, name: string): string[] {
	if (!existsSync(join(dir, name))) return [];
	const file = nodeDriver(join(dir, name));
	const has = file.all("SELECT 1 FROM sqlite_master WHERE name = 'storage'");
	const rows = has.length
		? file.all<{ key: string }>("SELECT key FROM storage ORDER BY key")
		: [];
	file.close();
	return rows.map(({ key }) => key);
}

/** An old plain file as expo-sqlite's kv-store left it. */
export function seedPlain(
	dir: string,
	rows: Readonly<Record<string, string>>,
): void {
	const plain = nodeDriver(join(dir, "ExpoSQLiteStorage"));
	plain.exec(
		"CREATE TABLE IF NOT EXISTS storage (key TEXT PRIMARY KEY NOT NULL, value TEXT); PRAGMA user_version = 1",
	);
	plain.runMany(
		"INSERT INTO storage (key, value) VALUES (?, ?)",
		Object.entries(rows),
	);
	plain.close();
}
