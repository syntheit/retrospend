/**
 * The phone's screens read again at every change of its store, and a read
 * starts a sync while a write to the server has not been read back
 * (catch-up.ts). Under a vault head nobody can read, every sync reports a
 * change (device-sync, sync.ts): the two together must not go round.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createRetrospendClient } from "@retrospend/api-client";
import { rowIdKey, setSumKey } from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { expect, it } from "vitest";
import {
	type Host,
	type Keys,
	memoryStore as memoryDisk,
	openProtectedStore,
	uploadAll,
} from "../../device-sync/src";
import { headId } from "../../device-sync/src/records";
import { memoryBackend } from "../../device-sync/test/memory-vault";
import { bundle } from "../build";
import { type FullRow, protectedClient } from "../src";
import { ledger, ZONE } from "./ledger";
import { loadHere } from "./phone";

it.each(["the phone holds the rows", "a phone that starts empty"])(
	"stops reading again by itself: %s",
	async (which) => {
		const p = await createWebPrimitives();
		const device = loadHere(await bundle());
		const backend = await memoryBackend();
		const { userId, vault } = backend;
		const [person, ...others] = ledger();
		const user = { ...(person as FullRow), id: userId };
		user.row = { ...user.row, id: userId };
		const key = new Uint8Array(32).fill(9);
		const accountKey = new Uint8Array(randomBytes(32));
		const keys: Keys = {
			sealWith: { key, keyId: new Uint8Array(16).fill(7) },
			find: () => key,
			idKey: rowIdKey(p, accountKey),
			sumKey: setSumKey(p, accountKey),
			userId,
		};
		const host: Host = {
			vault,
			protection: async () => ({ state: "ON", receipts: [] }),
			keys: () => keys,
			crypto: p,
			actions: memoryDisk(),
			cache: memoryDisk(),
			rows: {
				shared: async () => [structuredClone(user)],
				rates: async () => others.filter((r) => r.table === "ExchangeRate"),
			},
			handlers: device.handlers,
			newDb: device.createDeviceDb,
			timeZone: () => ZONE,
			now: () => Date.now(),
			sleep: async () => undefined,
			warn: () => undefined,
		};
		await uploadAll({ ...host, vault }, []);
		const store = await openProtectedStore(host);
		const api = protectedClient(
			createRetrospendClient({
				baseUrl: "https://example.test",
				// The write is taken and its answer lost: it is not read back.
				fetch: async () => {
					throw new TypeError("Network request failed");
				},
			}),
			store,
			{
				key: () => randomUUID(),
				seed: async () => randomUUID(),
				now: () => new Date(),
			},
		);
		if (which === "the phone holds the rows") await store.sync();
		await backend.damage(headId(p, keys));
		await store.sync();
		await api["shared-expenses"]
			.create(
				{
					id: "e",
					amount: "10",
					currency: "ARS",
					description: "Dinner",
					date: "2026-10-14",
					paidBy: { type: "user", id: userId },
					splitWith: [{ type: "user", id: userId }],
					splitMode: "EQUAL",
					categoryId: "food",
				},
				{ context: { idempotencyKey: "tap" } },
			)
			.catch(() => undefined);

		// The page reads one thing after another, as the debt payoff budget does.
		const read = async () => {
			await api.budget.month({}).catch(() => undefined);
			await api.budget.payoffProjection({}).catch(() => undefined);
		};
		let changes = 0;
		store.onChange(() => {
			changes++;
			if (changes < 30) void read();
		});
		await read();
		await new Promise((done) => setTimeout(done, 1500));
		expect(await store.isPartial()).toBe(true);
		expect(changes).toBeLessThan(5);
	},
	60_000,
);
