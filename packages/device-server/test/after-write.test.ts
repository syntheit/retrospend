/** After a write to the server the phone reads back what changed there, with a sync that began after it. */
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
import { memoryBackend } from "../../device-sync/test/memory-vault";
import { bundle } from "../build";
import { type FullRow, protectedClient } from "../src";
import { ledger, ZONE } from "./ledger";
import { loadHere } from "./phone";

it("shows the new home currency when it was changed from ARS to EUR while a sync was running", async () => {
	const p = await createWebPrimitives();
	const device = loadHere(await bundle());
	const { userId, vault } = await memoryBackend();
	const [person, ...others] = ledger();
	const user = { ...(person as FullRow), id: userId };
	user.row = { ...user.row, id: userId };
	const rates = others.filter((r) => r.table === "ExchangeRate");
	const euro = { ...(rates[0] as FullRow), id: "euro" };
	euro.row = {
		...euro.row,
		id: "euro",
		currency: "EUR",
		type: "official",
		rate: "0.9",
	};

	/** The next read of the user row waits here after it was read, as a slow network would. */
	let gate: Promise<void> | null = null;
	let reads = 0;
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
			shared: async () => {
				reads++;
				const row = structuredClone(user);
				await gate;
				return [row];
			},
			rates: async () => [...rates, euro],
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
	const remote = createRetrospendClient({
		baseUrl: "https://example.test",
		fetch: async (input, init) => {
			const change = await new Request(input as Request, init).json();
			user.row = { ...user.row, ...change };
			return Response.json({ ...change, monthlyIncome: null });
		},
	});
	const api = protectedClient(remote, store, {
		key: () => randomUUID(),
		seed: async () => randomUUID(),
		now: () => new Date(),
	});
	await store.sync();
	expect((await api.accounts.summary()).home).toBe("ARS");

	let open: () => void = () => undefined;
	gate = new Promise((done) => {
		open = done;
	});
	const running = store.sync();
	const before = reads;
	const change = api.settings.update({ homeCurrency: "EUR" });
	await new Promise((done) => setTimeout(done, 5));
	open();
	gate = null;
	expect((await change).homeCurrency).toBe("EUR");
	await running;
	expect(reads).toBeGreaterThan(before);
	expect((await api.accounts.summary()).home).toBe("EUR");
	expect((await api.settings.get()).homeCurrency).toBe("EUR");
	// It builds the bundle first, which takes longer on a busy machine.
}, 60_000);
