/**
 * Phones of one protected account for the tests on Postgres: the app's client
 * (protectedClient), the store of packages/device-sync, the server's handlers
 * in the built bundle over packages/device-db, real sealing, and the real v1
 * routes. Only a phone's disk is a map in memory.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
	createRetrospendClient,
	type RetrospendClient,
} from "@retrospend/api-client";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import {
	fromBase64Url,
	RECORD_SCHEMA_VERSION,
	rowIdKey,
	setSumKey,
	toBase64Url,
} from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { fullRow } from "@retrospend/device-db";
import { expect, vi } from "vitest";
import { secretOf } from "~/server/services/protection/switch-test-support";
import { protectedClient } from "../../../packages/device-server/src";
import type * as Bundle from "../../../packages/device-server/src/bundle";
import {
	confirmedIn,
	type FullRow,
	type Host,
	type Keys,
	memoryStore,
	openProtectedStore,
	remainingIn,
	type UploadHost,
	uploadAll,
} from "../../../packages/device-sync/src";
import { labelOf, periodIn } from "../../../packages/device-sync/src/period";
import { openWire, sealWrite } from "../../../packages/device-sync/src/records";
import { adminDb } from "../pg-harness";
import { answerTo } from "./phone-kit";

const p = await createWebPrimitives();

export interface Person {
	userId: string;
	headers: Record<string, string>;
	zone: string;
	bundle: typeof Bundle;
	/** A `busy` answer (503, nothing stored) is asked again, as a person does. */
	retriesBusy?: boolean;
}

/** What left the phones of a person, and the next answer to lose. */
export interface Net {
	/** Every request any phone made. */
	sent: string[];
	/** What was in them, the vault's aside. */
	bodies: string[];
	/** The next answer to this route is lost on the way back. */
	lose: string | null;
}

/** The key the vault fixtures give the account (vault-test-support.ts). */
function keysOf(userId: string): Keys {
	const accountKey = new Uint8Array(randomBytes(32));
	const keyId = new Uint8Array(16).fill(7);
	const key = new Uint8Array(32).fill(9);
	return {
		sealWith: { keyId, key },
		find: (id) => (id.every((b, i) => b === keyId[i]) ? key : undefined),
		idKey: rowIdKey(p, accountKey),
		sumKey: setSumKey(p, accountKey),
		userId,
	};
}

export const newDisk = () => ({ actions: memoryStore(), cache: memoryStore() });

/** Asked more than a person asks in a minute, by a test. */
export const forgetLimits = () => adminDb.apiRateLimit.deleteMany({});

export function phonesOf({
	userId,
	headers,
	zone,
	bundle,
	retriesBusy,
}: Person) {
	const net: Net = { sent: [], bodies: [], lose: null };
	const keys = keysOf(userId);
	/** The server, as a signed-in phone without the router reaches it. */
	const server = createRetrospendClient({
		baseUrl: "http://localhost:1997",
		authHeaders: () => headers,
		fetch: async (input, init) => {
			const request = new Request(input, init);
			const route = `${request.method} ${new URL(request.url).pathname}`;
			net.sent.push(route);
			if (request.method !== "GET" && !route.includes("/vault/"))
				net.bodies.push(await request.clone().text());
			const answer = await answerTo(request, retriesBusy);
			if (route !== net.lose) return answer;
			net.lose = null;
			throw new TypeError("Network request failed");
		},
	});

	/** The feed holds a write back while an older transaction is open anywhere on the server, another run's too. */
	const feedCaughtUp = () =>
		vi.waitFor(
			async () => {
				const [row] = await adminDb.$queryRaw<{ held: bigint }[]>`
					SELECT count(*) AS held FROM "vault_record"
					WHERE "userId" = ${userId}
					  AND "txid" >= pg_snapshot_xmin(pg_current_snapshot())`;
				expect(Number(row?.held)).toBe(0);
			},
			{ timeout: 20_000, interval: 50 },
		);

	const hostOn = (
		disk: ReturnType<typeof newDisk>,
		warned: string[],
	): Host & UploadHost => ({
		vault: {
			changes: (q) => server.vault.changes(q),
			writes: (w) => server.vault.writes(w),
			empty: () => server.vault.empty(),
		},
		protection: () => server.protection.state(),
		keys: () => keys,
		crypto: p,
		...disk,
		rows: {
			shared: async () =>
				(await server.sync.sharedRows()).rows as unknown as FullRow[],
			rates: async () =>
				(await adminDb.exchangeRate.findMany()).map((rate) =>
					fullRow("ExchangeRate", rate),
				),
		},
		handlers: bundle.handlers,
		newDb: bundle.createDeviceDb,
		timeZone: () => zone,
		now: () => Date.now(),
		sleep: async (ms) => {
			await forgetLimits();
			// Other test files write to the same cluster, and hold the feed back.
			if (ms >= 500) await feedCaughtUp();
			await new Promise((done) => setTimeout(done, Math.min(ms, 50)));
		},
		warn: (what, detail) => void warned.push(`${what}: ${detail}`),
	});

	/** A phone, opened on what its disk holds and synced. `over` changes what its host answers. */
	async function phone(disk = newDisk(), over: Partial<Host["rows"]> = {}) {
		const warned: string[] = [];
		const plain = hostOn(disk, warned);
		const host = { ...plain, rows: { ...plain.rows, ...over } };
		if (!(await adminDb.vaultRecord.count({ where: { userId } })))
			await uploadAll(host, []);
		const store = await openProtectedStore(host);
		const client: RetrospendClient = protectedClient(server, store, {
			key: () => randomUUID(),
			seed: async () => randomBytes(32).toString("base64url"),
			now: () => new Date(),
		});
		/** "syncing" is an honest answer while the feed is held back; asked again until it is whole. */
		/** `issues`: how many it has to list; null does not ask. */
		const sync = (issues: number | null = 0) =>
			vi.waitFor(
				async () => {
					await feedCaughtUp();
					expect({ ...(await store.sync()), warned }).toMatchObject({
						status: "ok",
						...(issues !== null && { issues }),
						...(issues === 0 && { warned: [] }),
					});
				},
				{ timeout: 30_000, interval: 50 },
			);
		await sync();
		return { api: client, sync, store, disk };
	}

	/**
	 * Turns protection on as a phone does, through the real routes: every row
	 * exported, sealed, uploaded, read back, and the commit. The account needs
	 * the keys of `addKeys`.
	 */
	async function turnOn(): Promise<void> {
		const rows: WireRecord[] = [];
		let cursor: string | undefined;
		do {
			const page = await server.protection.exportRows({ cursor, limit: 1000 });
			rows.push(...(page.rows as WireRecord[]));
			cursor = page.nextCursor ?? undefined;
		} while (cursor);
		const { digest, head } = await uploadAll(hostOn(newDisk(), []), rows);
		await server.protection.turnOn({
			authKey: secretOf(userId),
			format: RECORD_SCHEMA_VERSION,
			head,
			digest,
		});
		const user = await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
		});
		expect(user.protectionState).toBe("ON");
	}

	/** Protection is on for an account that has no rows: its vault is filled first, as it is only emptied before. */
	async function protectEmpty(): Promise<void> {
		await uploadAll(hostOn(newDisk(), []), []);
		await adminDb.user.update({
			where: { id: userId },
			data: { protectionState: "ON" },
		});
		// Of the phones, only what they send from here on is looked at.
		net.sent.length = 0;
	}

	/** The vault as it is now; the answer puts it back, as a server restored from a backup has it. */
	async function backup(): Promise<() => Promise<void>> {
		const records = await adminDb.vaultRecord.findMany({ where: { userId } });
		return async () => {
			await adminDb.vaultRecord.deleteMany({ where: { userId } });
			// Through the insert's own defaults: each gets its place in the feed anew.
			for (const { id, collectionId, entity, version, ciphertext } of records)
				await adminDb.$executeRaw`
					INSERT INTO "vault_record" ("userId", "id", "collectionId", "entity", "version", "ciphertext")
					VALUES (${userId}, ${id}, ${collectionId}, ${entity}, ${version}, ${Buffer.from(ciphertext ?? [])}::bytea)`;
			// The feed answers 410 to a cursor cut under another key set.
			await adminDb.$executeRaw`
				UPDATE "protection_key_set" SET "createdAt" = "createdAt" + interval '1 second'
				WHERE "userId" = ${userId}`;
		};
	}

	/** The budget as an app from before `column` sealed it, in the same place of the vault. */
	async function sealedBefore(column: string): Promise<void> {
		const all = await adminDb.vaultRecord.findMany({ where: { userId } });
		const open = (r: (typeof all)[number]) =>
			openWire(p, keys, {
				...r,
				ciphertext: toBase64Url(new Uint8Array(r.ciphertext ?? [])),
			} as never);
		const era = all.flatMap((r) => {
			const opened = open(r);
			const period = "payload" in opened && periodIn(opened.payload);
			return period ? [labelOf(p, period)] : [];
		})[0] as string;
		for (const r of all) {
			const opened = open(r);
			if (!("payload" in opened) || opened.payload.table !== "BudgetBook")
				continue;
			const { [column]: gone, ...row } = opened.payload.row as Record<
				string,
				never
			>;
			expect(gone).toBeDefined();
			const older = { ...opened.payload, row };
			// Under the nonce it has: the head counts that one.
			const nonce = new Uint8Array(r.ciphertext ?? []).slice(18, 42);
			const { ciphertext } = sealWrite(
				{ ...p, randomBytes: () => nonce },
				keys,
				r.id,
				r.version - 1,
				older,
				{ era, seen: opened.seen },
			);
			await adminDb.vaultRecord.update({
				where: { userId_id: { userId, id: r.id } },
				data: {
					ciphertext: Buffer.from(fromBase64Url(ciphertext ?? "") ?? []),
				},
			});
		}
	}

	/** The rows a phone would send back for a turn-off, whole or with records lost. */
	const goingBack = async ({ cache }: ReturnType<typeof newDisk>) => {
		const host = { crypto: p, keys: () => keys };
		const whole = await confirmedIn(host, cache);
		return [whole.rows, (await remainingIn(host, cache)).rows];
	};

	return {
		net,
		server,
		phone,
		turnOn,
		protectEmpty,
		backup,
		sealedBefore,
		goingBack,
	};
}
