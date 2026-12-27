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
import { rowIdKey, setSumKey } from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { fullRow } from "@retrospend/device-db";
import { expect, vi } from "vitest";
import { answerV1 } from "~/server/api/v1/core/__tests__/harness";
import { secretOf } from "~/server/services/protection/switch-test-support";
import { protectedClient } from "../../../packages/device-server/src";
import type * as Bundle from "../../../packages/device-server/src/bundle";
import {
	type FullRow,
	type Host,
	type Keys,
	memoryStore,
	openProtectedStore,
	uploadAll,
} from "../../../packages/device-sync/src";
import { adminDb } from "../pg-harness";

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

const BUSY_TRIES = 4;

const isBusy = async (answer: Response) =>
	answer.status === 503 && (await answer.clone().json()).code === "busy";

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
			let answer = await answerV1(request.clone());
			for (let n = 1; retriesBusy && n < BUSY_TRIES; n++) {
				if (!(await isBusy(answer))) break;
				await new Promise((done) => setTimeout(done, 500 * n));
				answer = await answerV1(request.clone());
			}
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
	): Host => ({
		vault: {
			changes: (q) => server.vault.changes(q),
			writes: (w) => server.vault.writes(w),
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
			head,
			digest,
		});
		const user = await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
		});
		expect(user.protectionState).toBe("ON");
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

	return { net, server, phone, turnOn, backup };
}
