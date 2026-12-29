import type { Receipt } from "@retrospend/device-sync/types";
import type * as SqliteStore from "@/data/sqlite-store";
import {
	ACTIONS,
	type App,
	accountKeys,
	attached,
	detachAll,
	everyTestOnASealedPhone,
	isOpen,
	receiptOf,
	SCOPE,
	server,
	startApp,
	until,
} from "../../test/protectedPhone";
import type * as EndProtection from "./endProtection";

// A server that ended the session and holds no keys for the account
// (test/protectedPhone.ts).

everyTestOnASealedPhone();

describe("a server that ended the session and has no keys for the account any more", () => {
	const VAULT = `protected:${SCOPE}:vault`;
	const tea = {
		title: "Secret tea",
		amount: "1",
		currency: "ARS",
		date: "2026-10-06",
	};
	/**
	 * A phone in use, with a change of its own, gets a 401, which takes its keys
	 * (useKeyUpkeep). The person signs in again: the key set is a 404, and the
	 * server says OFF. One more change waits in the outbox.
	 */
	async function signedInAgain(receiptsOf: (app: App) => Promise<Receipt[]>) {
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		const detach = await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => app.protectedAccount.lifecycle.status().sync === "ok");
		// An upload of its own, which a receipt has to know of.
		await app.api.expenses.create({ ...tea, title: "Secret cake" });
		await until(async () => {
			const vault = await app.account.store.durable.get(VAULT);
			return Object.keys(JSON.parse(vault ?? "{}").knows ?? {}).length > 0;
		});
		await until(() => app.protectedAccount.lifecycle.status().sync === "ok");
		server.before = async (path) => {
			if (path === "/vault/writes") throw new TypeError("no vault");
		};
		await app.api.expenses.create(tea);
		server.receipts = await receiptsOf(app);
		detach();
		await app.keySlot.keepOnly(null);
		await until(() => !isOpen(app));

		server.hasKeys = false;
		server.protection = "OFF";
		const again = await startApp(server);
		await attached(again);
		await again.api.platform.me();
		const taxi = "4b0c1f0a-0000-4000-8000-0000000000dd";
		await again.outbox.enqueue({
			clientId: taxi,
			entity: "expenses",
			kind: "create",
			targetId: taxi,
			baseVersion: null,
			payload: { ...tea, id: taxi, title: "Secret taxi" },
		});
		await expect(
			again.keySlot.unlock(
				again.account,
				"Old passphrase 1",
				again.api.protection as never,
			),
		).rejects.toMatchObject({ code: "notFound" });
		return again;
	}
	const ending = () => require("./endProtection") as typeof EndProtection;
	/** What the unlock screen offers, and what the tap and its confirm come to, whatever it offered. */
	async function tap(app: App) {
		const { offerToEnd, endProtectionHere } = ending();
		const real = global.fetch;
		global.fetch = server.fetch as typeof fetch;
		try {
			const settled = <T>(ask: Promise<T>) => ask.catch(() => "threw");
			return {
				offered: await settled(offerToEnd(app.account)),
				ended: await settled(
					endProtectionHere(app.account, null).then((ended) => ended !== null),
				),
			};
		} finally {
			global.fetch = real;
		}
	}
	const posts = () => server.requests.filter((r) => r === "POST /expenses");
	/** Nothing of the person's left, now or at the next tries, also after a restart. */
	async function nothingLeaves(app: App) {
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		for (let i = 0; i < 2; i++) await app.flush();
		detachAll();
		const later = await startApp(server);
		await attached(later);
		await later.api.platform.me();
		await later.flush();
		expect(later.protectionState.peek(SCOPE)).toBe("protected");
		expect(await later.outbox.pending()).toHaveLength(1);
		expect(posts()).toEqual([]);
		expect(server.bytes).not.toContain("Secret");
	}

	it.each<[string, (app: App) => Promise<Receipt[]>]>([
		["no receipt", async () => []],
		[
			"the receipt of a phone that did not know of all this one knows",
			async (app) => [await receiptOf(app, true)],
		],
		[
			"a receipt that is not of this period",
			async (app) => {
				const receipt = await receiptOf(app);
				return [{ ...receipt, head: receipt.head + 1 }];
			},
		],
	])(
		"with %s the tap ends nothing, and nothing leaves",
		async (_, receipts) => {
			const app = await signedInAgain(receipts);
			expect(await tap(app)).toEqual({ offered: null, ended: false });
			await nothingLeaves(app);
		},
	);

	it.each<[string, (at: string) => Promise<string | null>]>([
		[
			"cannot be read",
			async () => {
				throw new Error("database is locked");
			},
		],
		["is damaged", async () => "{"],
	])("ends nothing when the phone's own store %s", async (_, answer) => {
		const app = await signedInAgain(async (first) => [await receiptOf(first)]);
		const { durable } = app.account.store;
		const { get } = durable;
		const broken = jest
			.spyOn(durable, "get")
			.mockImplementation((key) => (key === VAULT ? answer(key) : get(key)));
		expect(await tap(app)).toEqual({ offered: "threw", ended: "threw" });
		broken.mockRestore();
		await nothingLeaves(app);
	});

	it("ends nothing when the account's store is not there to ask", async () => {
		const app = await signedInAgain(async () => []);
		const sqlite = require("@/data/sqlite-store") as typeof SqliteStore;
		const gone = jest.spyOn(sqlite, "accountStore").mockResolvedValue(null);
		expect(await tap(app)).toEqual({ offered: null, ended: false });
		gone.mockRestore();
		await nothingLeaves(app);
	});

	it("with the receipt of this period the tap ends it: what only this phone has goes out once, and its rows go", async () => {
		const app = await signedInAgain(async (first) => [await receiptOf(first)]);
		expect(await tap(app)).toEqual({
			// The change in its own store, and the one in the outbox.
			offered: { waiting: 2 },
			ended: true,
		});
		expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
		expect(posts()).toHaveLength(1);
		await app.flush();
		expect(posts()).toHaveLength(2);
		// The app opens, and finishes what is left as after any turn-off.
		expect(await app.protectedAccount.lifecycle.resumable?.()).toBeNull();
		const { cache, durable } = app.account.store;
		expect(await cache.keys(`protectedRows:${SCOPE}:`)).toEqual([]);
		expect(await durable.keys(`protected:${SCOPE}:`)).toEqual([]);
	});

	it("does not take the receipt of this period from a server that says ON", async () => {
		const app = await signedInAgain(async (first) => [await receiptOf(first)]);
		server.protection = "ON";
		await app.api.platform.me();
		expect(await tap(app)).toEqual({ offered: null, ended: false });
		await nothingLeaves(app);
	});

	/** As on a phone that never pulled: no period, and no change of its own. */
	async function holdNothing({ account }: App) {
		const { durable } = account.store;
		await durable.delete(VAULT);
		for (const key of await durable.keys(ACTIONS)) await durable.delete(key);
	}

	it("on a phone that holds no period and a change of its own nothing ends, and the change stays", async () => {
		const app = await signedInAgain(async () => []);
		const { durable } = app.account.store;
		await durable.delete(VAULT);
		const own = await durable.keys(ACTIONS);
		expect(own.length).toBeGreaterThan(0);
		expect(await tap(app)).toEqual({ offered: null, ended: false });
		expect(await durable.keys(ACTIONS)).toEqual(own);
		await nothingLeaves(app);
	});

	it("on a phone that holds no period the person's confirm ends it", async () => {
		const app = await signedInAgain(async () => []);
		await holdNothing(app);
		// The change in the outbox.
		expect(await tap(app)).toEqual({ offered: { waiting: 1 }, ended: true });
		expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
		// Its rows were still here, and the server gives none in the clear.
		const { durable } = app.account.store;
		expect(await durable.keys(`protected:${SCOPE}:aside:`)).not.toEqual([]);
	});

	it("a refused or set-aside change from an earlier turn-off is no reason to refuse, and stays", async () => {
		const app = await signedInAgain(async () => []);
		await holdNothing(app);
		const { durable } = app.account.store;
		const left = [
			`protected:${SCOPE}:issue:left`,
			`protected:${SCOPE}:aside:left`,
		];
		await durable.set(
			left[0] as string,
			JSON.stringify({ id: "left", kind: "refused" }),
		);
		await durable.set(
			left[1] as string,
			JSON.stringify({ id: "left", at: 0, rows: [] }),
		);
		// The change in the outbox, and nothing for what stays here.
		expect(await tap(app)).toEqual({ offered: { waiting: 1 }, ended: true });
		for (const key of left) expect(await durable.get(key)).not.toBeNull();
	});

	/** A change like the one signedInAgain leaves waiting, under `n`. */
	const waiting = (n: number, targetId?: string) => {
		const clientId = `4b0c1f0a-0000-4000-8000-0000000000e${n}`;
		return {
			clientId,
			entity: "expenses",
			kind: "create" as const,
			targetId: targetId ?? clientId,
			baseVersion: null,
			payload: { ...tea, id: clientId, title: `Secret ride ${n}` },
		};
	};

	it.each([
		{ period: false, queued: 0 },
		{ period: false, queued: 1 },
		{ period: false, queued: 3 },
		{ period: true, queued: 0 },
		{ period: true, queued: 1 },
		{ period: true, queued: 3 },
	])(
		"offers the number that leaves after the tap (period: $period, in the outbox: $queued)",
		async ({ period, queued }) => {
			const app = await signedInAgain(async (first) => [
				await receiptOf(first),
			]);
			if (!period) await holdNothing(app);
			const [taxi] = await app.outbox.pending();
			if (queued === 0) await app.outbox.discard(taxi?.clientId ?? "");
			for (let n = 1; n < queued; n++) await app.outbox.enqueue(waiting(n));
			// Parked, and one behind it for the same row: neither ever goes.
			const parked = waiting(8);
			await app.outbox.enqueue(parked);
			await app.outbox.markConflict(parked.clientId, "refused");
			await app.outbox.enqueue(waiting(9, parked.clientId));
			// Nothing sends a kind of write this build does not know.
			await app.outbox.enqueue({ ...waiting(7), entity: "somethingElse" });
			// A refused and a set-aside change stay here: neither is offered.
			const { durable } = app.account.store;
			await durable.set(
				`protected:${SCOPE}:issue:left`,
				JSON.stringify({
					id: "left",
					kind: "refused",
					action: { route: ["expenses", "create"], input: {}, key: "left" },
					error: { code: "invalid", status: 400 },
				}),
			);
			await durable.set(
				`protected:${SCOPE}:aside:left`,
				JSON.stringify({ id: "left", at: 0, rows: [] }),
			);

			const { offered, ended } = await tap(app);
			expect(ended).toBe(true);
			await app.protectedAccount.lifecycle.resumable?.();
			await app.flush();
			// With a period, the change in the phone's own store goes too.
			const leaving = queued + (period ? 1 : 0);
			expect(posts()).toHaveLength(leaving);
			expect(offered).toEqual({ waiting: leaving });
		},
	);

	it.each(["keySetChanged", "unreadable"] as const)(
		"nor when nothing else is in its way, and the keys are %s: they may be the last copy",
		async (status) => {
			const app = await signedInAgain(async () => []);
			await holdNothing(app);
			jest.spyOn(app.keySlot, "load").mockResolvedValue(status);
			expect(await tap(app)).toEqual({ offered: null, ended: false });
			await nothingLeaves(app);
		},
	);

	it.each(["ready", "keySetChanged", "unreadable"] as const)(
		"ends nothing while the phone's keys are %s",
		async (status) => {
			const app = await signedInAgain(async () => []);
			await app.account.store.durable.delete(VAULT);
			jest.spyOn(app.keySlot, "load").mockResolvedValue(status);
			expect(await tap(app)).toEqual({ offered: null, ended: false });
			await nothingLeaves(app);
		},
	);
});
