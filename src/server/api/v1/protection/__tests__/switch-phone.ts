/**
 * A phone for the tests that turn protection on and off, through the real
 * routes: it exports the rows, seals each one, uploads them with a head record,
 * and later opens the vault again and sends the rows back. Nothing it sends
 * back comes from the rows it exported, only from what it opened.
 */
import { createHash, randomBytes } from "node:crypto";
import { contract, type VaultWriteDto } from "@retrospend/api-contract";
import {
	recordKey,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import {
	decodeSealed,
	fromBase64Url,
	openRecord,
	type Primitives,
	RECORD_SCHEMA_VERSION,
	rowPrint,
	rowsDigest,
	sealName,
	toHex,
} from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { secretOf } from "~/server/services/protection/switch-test-support";
import {
	contextOf,
	KEY,
	KEY_ID_HEX,
	sealer,
	writeOf,
} from "~/server/services/vault/vault-test-support";
import { adminDb, openTransactionsEnded } from "~/test/pg-harness";
import { asMobile, call, expectBody } from "../../core/__tests__/harness";
import {
	type Page,
	pull,
	toWire,
} from "../../vault/__tests__/vault-route-support";

const HEAD = "head";

/** The id a record is stored under: opaque to the server, the same for one row every time. */
const recordId = (record: WireRecord) =>
	createHash("sha256")
		.update(JSON.stringify(recordKey(record)))
		.digest("base64url");

export interface Phone {
	userId: string;
	headers: Record<string, string>;
	/** The head it last wrote: its version, and the nonce it sealed it with. */
	head: { id: string; version: number; seal: string };
	/** Every record's vault version. */
	versions: Map<string, number>;
}

export async function newPhone(userId: string): Promise<Phone> {
	return {
		userId,
		headers: await asMobile(userId),
		head: { id: HEAD, version: 0, seal: "" },
		versions: new Map(),
	};
}

/** Every page of GET /me/protection/rows. */
export async function exportAll(phone: Phone): Promise<WireRecord[]> {
	const rows: WireRecord[] = [];
	let cursor = "";
	for (;;) {
		const page = await expectBody<{
			rows: WireRecord[];
			nextCursor: string | null;
		}>(
			await call(
				`/me/protection/rows?limit=1000${cursor && `&cursor=${encodeURIComponent(cursor)}`}`,
				{ headers: phone.headers },
			),
			contract.protection.exportRows,
		);
		rows.push(...page.rows);
		if (!page.nextCursor) return rows;
		cursor = page.nextCursor;
	}
}

let primitives: Primitives | undefined;
export const loadPrimitives = async () =>
	(primitives ??= await createWebPrimitives());

export async function digest(rows: readonly WireRecord[]): Promise<string> {
	const p = await loadPrimitives();
	return rowsDigest(
		p,
		rows.map((r) => rowPrint(p, recordKey(r), r.row)),
	);
}

const sealOf = (writes: readonly VaultWriteDto[]) =>
	sealName(
		decodeSealed(writes.find(({ id }) => id === HEAD)?.ciphertext as string),
	);

/** Seals and uploads the rows; every batch moves the head, as the plan says. */
export async function upload(
	phone: Phone,
	rows: readonly WireRecord[],
): Promise<void> {
	const seal = await sealer();
	// A real phone waits out the 30 batches a minute; a test starts with none used.
	await adminDb.apiRateLimit.deleteMany({
		where: { key: `vault-writes:${phone.userId}` },
	});
	for (let i = 0; i === 0 || i < rows.length; i += 400) {
		const writes: VaultWriteDto[] = [
			writeOf(seal, phone.userId, HEAD, phone.head.version, {
				record: { batch: i },
			}),
			...rows.slice(i, i + 400).map((record) => {
				const id = recordId(record);
				const base = phone.versions.get(id) ?? 0;
				phone.versions.set(id, base + 1);
				return writeOf(seal, phone.userId, id, base, {
					record: { table: record.table, row: record.row },
				});
			}),
		].map(toWire);
		await expectBody(
			await call("/vault/writes", {
				method: "POST",
				headers: phone.headers,
				body: { writes },
				idempotent: true,
			}),
			contract.vault.writes,
		);
		phone.head.version += 1;
		phone.head.seal = sealOf(writes);
	}
}

/**
 * Pulls the whole vault and opens every row in it. The feed holds a row back
 * while an older transaction is open anywhere on the server, so this waits for
 * those first (other test files write at the same time).
 */
export async function openVault(phone: Phone): Promise<WireRecord[]> {
	await openTransactionsEnded();
	const p = await loadPrimitives();
	const rows: WireRecord[] = [];
	let cursor = "";
	for (;;) {
		const page: Page = await pull(
			phone.headers,
			`?limit=1000${cursor && `&cursor=${encodeURIComponent(cursor)}`}`,
		);
		for (const r of page.records) {
			if (r.id === HEAD || r.ciphertext === null) continue;
			const opened = openRecord(
				p,
				(keyId) => (toHex(keyId) === KEY_ID_HEX ? KEY.key : undefined),
				contextOf(phone.userId, r.id, r.version - 1),
				fromBase64Url(r.ciphertext) as Uint8Array,
			);
			rows.push(opened.record as unknown as WireRecord);
		}
		if (!page.hasMore) return rows;
		cursor = page.cursor;
	}
}

/** What a commit is sent with when a test does not say: the secret, and tries left. */
export interface CommitOptions {
	key?: string | true;
	/** Another secret than the account's. */
	authKey?: string;
	/** Leaves the counted tries as they are; otherwise the call starts with none used. */
	keepTries?: true;
	nothingToRestore?: true;
	/** The digest of the rows, when the caller made it already. */
	digestText?: string;
	/** What a turn-off leaves; one for this phone's head when a test does not say. Null sends none. */
	receipt?: { head: number; tag: string; knows: string } | null;
}

export const newTag = () => randomBytes(32).toString("base64url");
/** What the phone sealed for its other phones: 1,064 bytes, 1,419 characters. */
export const newKnows = () => randomBytes(1064).toString("base64url");

async function commit(
	phone: Phone,
	path: string,
	digestText: string,
	options: CommitOptions,
	more: object = {},
) {
	if (!options.keepTries)
		await adminDb.apiRateLimit.deleteMany({
			where: {
				OR: [
					{ key: { startsWith: `pwchange:${phone.userId}` } },
					{ key: `protection-switch:${phone.userId}` },
				],
			},
		});
	return call(path, {
		method: "POST",
		headers: phone.headers,
		body: {
			authKey: options.authKey ?? secretOf(phone.userId),
			head: phone.head,
			digest: digestText,
			...(options.nothingToRestore && { nothingToRestore: true }),
			...more,
		},
		idempotent: options.key ?? true,
	});
}

/** POST /me/protection/on with what this phone holds. */
export const turnOn = (
	phone: Phone,
	digestText: string,
	options: CommitOptions & {
		/** The form of the records, as another app would say it; null says none. */
		format?: number | null;
	} = {},
) => {
	const { format = RECORD_SCHEMA_VERSION } = options;
	const more = format === null ? {} : { format };
	return commit(phone, "/me/protection/on", digestText, options, more);
};

/** Exports, seals, uploads, reads back and turns on. Returns the rows it opened from the vault. */
export async function protect(phone: Phone): Promise<WireRecord[]> {
	await upload(phone, await exportAll(phone));
	const rows = await openVault(phone);
	await expectBody(
		await turnOn(phone, await digest(rows)),
		contract.protection.turnOn,
	);
	return rows;
}

/** Sends opened rows back in pages. */
export async function stage(
	phone: Phone,
	rows: readonly WireRecord[],
): Promise<void> {
	for (let i = 0; i < rows.length; i += 500)
		await expectBody(
			await stagePage(phone, rows.slice(i, i + 500)),
			contract.protection.stageRows,
		);
}

export const stagePage = (phone: Phone, rows: readonly unknown[]) =>
	call("/me/protection/off/rows", {
		method: "POST",
		headers: phone.headers,
		body: { rows },
		idempotent: true,
	});

/** POST /me/protection/off for the rows staged. */
export const turnOff = async (
	phone: Phone,
	rows: readonly WireRecord[],
	options: CommitOptions = {},
) =>
	commit(
		phone,
		"/me/protection/off",
		options.digestText ?? (await digest(rows)),
		options,
		{
			...(options.receipt !== null && {
				receipt: options.receipt ?? {
					head: phone.head.version,
					tag: newTag(),
					knows: newKnows(),
				},
			}),
		},
	);
