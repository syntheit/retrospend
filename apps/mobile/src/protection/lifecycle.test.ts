import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReadCache } from "@/data/cache";
import type * as SqliteStore from "@/data/sqlite-store";
import type * as Catalog from "@/features/entry/catalog";
import type * as Home from "@/features/home/source";
import type * as LoadCached from "@/features/read/loadCached";
import type * as ReadReader from "@/features/read/reader";
import type * as PollAccount from "@/push/pollAccount";
import { disk } from "../../test/fileSystem";
import {
	ACTIONS,
	type App,
	accountKeys,
	attached,
	BASE,
	dir,
	everyTestOnASealedPhone,
	inFullTime,
	isOpen,
	LUNCH_ID,
	ME,
	mockApp,
	mockKeystore,
	mockOutside,
	mockPhone,
	SCOPE,
	sealLunch,
	server,
	startApp,
	titles,
	until,
	wholeRow,
} from "../../test/protectedPhone";
import { fileOf } from "../../test/storeDisk";
import type * as OpenAccount from "./open-account";

// A protected account on the phone: opening, reading, writing and closing its
// store (test/protectedPhone.ts). Turning protection on and off is in
// lifecycle-switch, an end elsewhere in lifecycle-elsewhere and lifecycle-no-keys.

everyTestOnASealedPhone();

it("P06: after an app restart the phone opens its records without asking again, also with no connection", async () => {
	const first = await startApp(server);
	await first.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(first);
	expect(isOpen(first)).toBe(false);
	expect(first.protectedAccount.lifecycle.status().sync).toBe("locked");
	await first.keySlot.adopt(first.account, accountKeys());
	await until(() => isOpen(first));
	expect(await titles(first)).toEqual(["Secret lunch"]);

	// The app is killed: it closes nothing.
	server.online = false;
	const second = await startApp(server);
	const from = Date.now();
	await attached(second);
	await until(() => isOpen(second));
	// It does not wait for a first pull it had before.
	expect(Date.now() - from).toBeLessThan(10_000);
	expect(await titles(second)).toEqual(["Secret lunch"]);
	expect(server.requests.filter((r) => r.includes("/keys"))).toEqual([]);
});

it("P27: titles and amounts are on the phone in files with a cipher only", async () => {
	const app = await startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(app);
	await app.keySlot.adopt(app.account, accountKeys());
	await until(() => app.protectedAccount.lifecycle.status().sync === "ok");
	await app.api.expenses.create({
		title: "Secret tea",
		amount: "777123",
		currency: "ARS",
		date: "2026-10-06",
	});
	await titles(app);
	await until(() => app.protectedAccount.lifecycle.status().sync === "ok");
	// The disk of this test holds what a cipher would hide, and knows which
	// files were given a key before anything was written.
	const text = (name: string) =>
		readFileSync(join(dir, name)).toString("latin1");
	const names = readdirSync(dir);
	for (const secret of ["Secret lunch", "Secret tea", "777123"]) {
		const holding = names.filter((name) => text(name).includes(secret));
		expect(holding.length).toBeGreaterThan(0);
		for (const name of holding) {
			const file = name.replace(/-(journal|wal|shm)$/, "");
			expect(mockPhone.files.get(file)).toMatch(/^[0-9a-f]{64}$/);
		}
		expect(JSON.stringify([...mockKeystore])).not.toContain(secret);
		expect(JSON.stringify([...disk])).not.toContain(secret);
	}
});

it("the name a phone counts its uploads under is kept out of its backups too, and a phone that lost it there takes another", async () => {
	const app = await startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(app);
	await app.keySlot.adopt(app.account, accountKeys());
	const isIn = () => app.protectedAccount.lifecycle.status().sync === "ok";
	const buy = async (title: string) => {
		await until(isIn);
		const uploads = () =>
			server.requests.filter((r) => r.startsWith("POST /vault/writes")).length;
		const before = uploads();
		await app.api.expenses.create({
			title,
			amount: "7",
			currency: "ARS",
			date: "2026-10-06",
		});
		await until(() => uploads() > before && isIn());
		return [...mockOutside.values()];
	};
	const [first] = await buy("Tea");
	expect(await buy("Coffee")).toEqual([first]);
	// As after the phone was put back to its own backup.
	mockOutside.clear();
	const [next] = await buy("Mate");
	expect(next).toBeTruthy();
	expect(next).not.toBe(first);
});

describe("a protected phone with no connection", () => {
	const PERSON = {
		type: "shadow",
		id: "bob",
		key: "shadow:bob",
		name: "Bob from work",
		imageUrl: null,
	};
	const plain = {
		"/people": {
			home: "ARS",
			needs: [],
			people: [{ person: PERSON, parts: [] }],
		},
		"/projects": { items: [] },
		"/currencies": {
			items: [
				{ code: "ARS", rateTypes: [] },
				{ code: "EUR", rateTypes: ["official"] },
			],
			nextCursor: "2",
		},
		"/currencies?limit=200&cursor=2": {
			items: [{ code: "JPY", rateTypes: ["official"] }],
			nextCursor: null,
		},
		"/profile": { name: "Ana" },
		"/people/shadow/bob": { person: PERSON, rows: [] },
		"/projects/trip": { id: "trip", expenses: [] },
		"/shared-expenses/dinner": { id: "dinner" },
	};
	/** Home shows the entries of this month. */
	const today = new Date().toISOString().slice(0, 10);
	const me = { homeCurrency: "ARS", defaultCurrency: "ARS" };
	/** As the screens have it for a protected account. */
	const NO_CACHE = {
		read: async () => null,
		write: async () => undefined,
	} as unknown as ReadCache;
	const read = (app: App) => {
		const { loadEntryCatalog } =
			require("@/features/entry/catalog") as typeof Catalog;
		const { fetchHome } = require("@/features/home/source") as typeof Home;
		const { loadCached } =
			require("@/features/read/loadCached") as typeof LoadCached;
		return {
			catalog: () => loadEntryCatalog(app.api, NO_CACHE, me, () => undefined),
			home: () =>
				loadCached(
					null,
					{ name: "home", schema: 1 },
					fetchHome(app.api),
					() => undefined,
				),
		};
	};
	/** Protected and synced, with no screen opened yet. */
	async function online() {
		Object.assign(server.plain, plain);
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => server.requests.includes("GET /profile"));
		await until(() => app.protectedAccount.lifecycle.status().sync === "ok");
		return app;
	}

	it("opens the composer and Home, adds and edits an expense, also after a restart and before any screen was opened", async () => {
		await online();
		server.online = false;
		// The app is killed.
		const app = await startApp(server);
		await attached(app);
		await until(() => isOpen(app));
		const { catalog, home } = read(app);
		expect(await catalog()).toMatchObject({
			status: "ready",
			stale: true,
			catalog: {
				people: [{ name: "Bob from work" }],
				// The second page too.
				currencies: ["ARS", "EUR", "JPY"],
			},
		});
		// Whoever cannot say that the answer is old gets none.
		await expect(app.api.people.list()).rejects.toThrow("Network");
		const added = await app.api.expenses.create({
			title: "Secret tea",
			amount: "1",
			currency: "ARS",
			date: today,
		});
		const { id } = added.expense;
		const { updatedAt } = await app.api.expenses.get({ id });
		await app.api.expenses.update({
			id,
			title: "Secret coffee",
			amount: "2",
			currency: "ARS",
			date: today,
			expectedUpdatedAt: updatedAt,
		});
		const shown = await home();
		if (shown.status !== "ready") throw new Error(shown.status);
		// Its own rows are of now; the line says of when the rest is.
		expect(shown.data.recent.items.map((e) => e.title)).toEqual([
			"Secret coffee",
		]);
		expect(await titles(app)).toEqual(["Secret coffee", "Secret lunch"]);
		expect(Date.parse(String(shown.staleSince))).toBeLessThan(Date.now());
		expect(server.bytes).not.toContain("Secret");
	});

	it("keeps the server's answers under the account's key alone, and gives them to nobody after a sign-out", async () => {
		const app = await online();
		const { cache } = app.account.store;
		const names = await cache.keys(`cache:${SCOPE}:kept.`);
		expect(names.length).toBeGreaterThanOrEqual(4);
		// In the account's own file, whose key goes with the account; nothing of it is in the device file.
		const { phoneStore, deviceStore } =
			require("@/data/sqlite-store") as typeof SqliteStore;
		for (const key of await deviceStore.keys(""))
			expect(await deviceStore.get(key)).not.toContain("Bob");
		// The person's own category is no part of what is kept.
		for (const name of names)
			expect(await cache.get(name)).not.toContain("Secret");
		server.online = false;
		await phoneStore.destroyAccount(SCOPE);
		await expect(cache.keys("")).rejects.toThrow();
		await expect(app.api.people.list()).rejects.toThrow();
	});

	it("every screen of the phone's own rows opens, and one of the server's rows once it was opened before", async () => {
		const app = await online();
		const { readWith } = require("@/features/read/reader") as typeof ReadReader;
		const { api } = app;
		// The calls of each screen's source file.
		const own: Record<string, () => Promise<unknown>> = {
			activity: () => api.expenses.list({}),
			entry: () => api.expenses.get({ id: LUNCH_ID }),
			search: () => api.search.search({ q: "Secret" }),
			insights: () => api.figures.insightsMonths({ to: today }),
			budget: () => api.budget.month({}),
			wealth: () =>
				Promise.all([
					api.accounts.list(),
					api.accounts.netWorth({ days: 365, changeDays: 30 }),
					api.accounts.summary(),
					api.accounts.order(),
				]),
			recurring: () =>
				Promise.all([api.recurring.list({}), api.recurring.summary()]),
			rates: () => api.currencies.rateTable(),
			categories: () => api.categories.list({ limit: 200 }),
			settings: () => api.settings.get(),
		};
		const filled: typeof own = {
			people: () => api.people.list(),
			projects: () => api.projects.list(),
			profile: () => api.profile.get(),
			"account currencies": () => api.currencies.list({ limit: 200 }),
		};
		const onceOpened: typeof own = {
			person: () => api.people.get({ type: "shadow", id: "bob" }),
			project: () => api.projects.get({ id: "trip" }),
			"project summary": () => api.projects.summary({ id: "trip" }),
			"shared cost": () => api["shared-expenses"].get({ id: "dinner" }),
			notices: () => api.notifications.list({ limit: 50 }),
			"notice settings": () => api.notifications.getPreferences(),
			"payment methods": () => api["payment-methods"].list(),
		};
		server.online = false;
		for (const [name, screen] of Object.entries(own))
			expect([name, (await readWith(screen)).since]).toEqual([name, null]);
		for (const [name, screen] of Object.entries(filled))
			expect([name, (await readWith(screen)).since]).toEqual([
				name,
				expect.any(String),
			]);
		for (const [name, screen] of Object.entries(onceOpened)) {
			await expect(readWith(screen)).rejects.toThrow("Network");
			server.online = true;
			await readWith(screen);
			server.online = false;
			expect([name, (await readWith(screen)).since]).toEqual([
				name,
				expect.any(String),
			]);
		}
	});

	it("asks for them again at the next connection", async () => {
		const app = await online();
		server.online = false;
		const { home } = read(app);
		expect(await home()).toMatchObject({ staleSince: expect.any(String) });
		server.online = true;
		server.plain["/people"] = {
			...plain["/people"],
			people: [
				{
					person: { ...PERSON, name: "Robert" },
					parts: [],
					group: "owed",
				},
			],
		};
		expect(await home()).toMatchObject({
			staleSince: null,
			data: { owers: [{ name: "Robert" }] },
		});
	});
});

it("P54: a phone with unsent plain writes sends none of them in the clear once protection came on elsewhere", async () => {
	// Signed in and unprotected, it wrote offline.
	const before = await startApp(server);
	await before.protectionState.learn(SCOPE, { protection: "OFF" });
	const id = "4b0c1f0a-0000-4000-8000-0000000000aa";
	await before.outbox.enqueue({
		clientId: id,
		entity: "expenses",
		kind: "create",
		targetId: id,
		baseVersion: null,
		payload: {
			id,
			title: "Secret taxi",
			amount: "5",
			currency: "ARS",
			date: "2026-10-06",
		},
	});

	// Protection came on elsewhere. The app starts, tries to send, and again.
	const app = await startApp(server);
	await attached(app);
	for (let i = 0; i < 3; i++) await app.flush();
	expect(app.protectionState.peek(SCOPE)).toBe("protected");
	expect(await app.outbox.pending()).toHaveLength(1);
	expect(server.bytes).not.toContain("Secret");

	// The person signs in and unlocks.
	await app.keySlot.adopt(app.account, accountKeys());
	await until(() => isOpen(app));
	await until(async () => (await app.outbox.all()).length === 0);
	expect((await titles(app)).sort()).toEqual(["Secret lunch", "Secret taxi"]);
	await until(() => app.protectedAccount.lifecycle.status().sync === "ok");
	await until(() => server.requests.includes("POST /vault/writes"));
	expect(server.bytes).not.toContain("Secret");
	expect(server.requests.filter((r) => r.includes("/expenses"))).toEqual([]);
});

describe("the Android poll of a protected account", () => {
	const day = (n: number) =>
		new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
	/** What two runs post; the first only finds the feed's end. */
	async function polled(app: App) {
		const { pollAccount } = require("@/push/pollAccount") as typeof PollAccount;
		const poll = () =>
			pollAccount(
				{ baseUrl: BASE, meId: ME },
				app.account.store,
				server.fetch as typeof fetch,
			);
		const first = await poll();
		await first.commit();
		server.events = [
			{
				id: "ev1",
				cursor: "c2",
				type: "payment.recorded",
				occurredAt: new Date().toISOString(),
				actorUserId: "bob",
				entity: { type: "payment", id: "p1" },
				data: { ids: {}, amounts: [], truncated: false },
			},
		];
		const second = await poll();
		return [...first.notifications, ...second.notifications]
			.map((n) => n.key)
			.sort();
	}
	const template = (over: object) =>
		wholeRow("RecurringTemplate", {
			userId: ME,
			name: "Secret gym",
			amount: "9000",
			currency: "ARS",
			frequency: "MONTHLY",
			isActive: true,
			direction: "OUT",
			...over,
		});

	it("P46: announces what others did and the recurring items that wait for the person, and posts the others itself", async () => {
		await sealLunch(server, [
			template({
				id: "gym",
				amountMode: "ASK",
				nextDueDate: `${day(-1)}T00:00:00.000Z`,
			}),
			template({
				id: "rent",
				name: "Secret rent",
				amountMode: "FIXED",
				autoPay: true,
				nextDueDate: `${day(-1)}T00:00:00.000Z`,
			}),
			template({
				id: "later",
				amountMode: "ASK",
				nextDueDate: `${day(5)}T00:00:00.000Z`,
			}),
		]);
		server.protection = "ON";
		const app = await startApp(server);
		await app.keySlot.keepOnly(app.slot);
		await app.keySlot.adopt(app.account, accountKeys());
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		server.bytes = "";
		expect(await polled(app)).toEqual([
			"event:ev1",
			`recurring:gym:${day(-1)}`,
		]);
		expect(isOpen(app)).toBe(false);
		expect(server.bytes).not.toContain("Secret");
	});

	it("still announces what others did on a phone without the keys", async () => {
		const app = await startApp(server);
		await app.keySlot.keepOnly(app.slot);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		expect(await polled(app)).toEqual(["event:ev1"]);
	});
});

it("an account without protection loads none of it, also with keys on the phone", async () => {
	server.protection = "OFF";
	const app = await startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "OFF" });
	await attached(app);
	await app.keySlot.adopt(app.account, accountKeys());
	app.again();
	await app.flush();
	expect(await app.protectedAccount.lifecycle.resumable()).toBeNull();
	await new Promise((r) => setTimeout(r, 50));
	expect(mockApp.heavyLoads).toBe(0);
	expect(isOpen(app)).toBe(false);
});

describe("what closes the store", () => {
	const opened = async () => {
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		const detach = await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => isOpen(app));
		return { app, detach };
	};

	it("the readable export is in its file when its address is answered", async () => {
		const { app } = await opened();
		const { uri } = await app.protectedAccount.lifecycle.exportData();
		expect(disk.get(uri)).toBeTruthy();
	});

	it("an export that could not be written whole leaves no file", async () => {
		const { app } = await opened();
		disk.clear();
		const { File } = require("expo-file-system");
		const full = jest
			.spyOn(File.prototype, "write")
			.mockRejectedValueOnce(new Error("disk full"));
		await expect(app.protectedAccount.lifecycle.exportData()).rejects.toThrow(
			"disk full",
		);
		expect(full).toHaveBeenCalled();
		expect([...disk.keys()]).toEqual([]);
		full.mockRestore();
	});

	it("wiped keys: nothing is answered any more, and unlocking opens it again", async () => {
		const { app } = await opened();
		await app.keySlot.wipe(app.slot);
		await until(() => !isOpen(app));
		await expect(titles(app)).rejects.toMatchObject({
			code: "protected_account",
		});
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => isOpen(app));
	});

	it("keys wiped while it opens: it is never handed to the app", async () => {
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		const handed = jest.spyOn(app.localStore, "open");
		const closed = jest.spyOn(app.localStore, "close");
		let wiped = false;
		server.before = async (path) => {
			if (path !== "/vault/changes" || wiped) return;
			wiped = true;
			await app.keySlot.wipe(app.slot);
		};
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => wiped && closed.mock.calls.length > 0);
		expect(handed).not.toHaveBeenCalled();
	});

	it("a store that does not open ends a background task without its work", async () => {
		const app = await startApp(server);
		await app.keySlot.keepOnly(app.slot);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await app.keySlot.adopt(app.account, accountKeys());
		jest.spyOn(console, "warn").mockImplementation(() => undefined);
		mockApp.openFails = true;
		const work = jest.fn(async () => undefined);
		expect(await app.protectedAccount.inBackground(app.account, work)).toBe(
			false,
		);
		expect(work).not.toHaveBeenCalled();
	});

	it("the session's end (sign-out, another account): nothing is answered any more, and the unsent write stays", async () => {
		const { app, detach } = await opened();
		server.online = false;
		await app.api.expenses.create({
			title: "Secret offline",
			amount: "1",
			currency: "ARS",
			date: "2026-10-06",
		});
		detach();
		await until(() => !isOpen(app));
		const { countUnsent } = require("@retrospend/device-sync/action-log");
		const { actionsOf } = require("./open-account") as typeof OpenAccount;
		expect(await countUnsent(actionsOf(app.account))).toBeGreaterThan(0);
	});

	it("a background task shares the app's store, opens its own when there is none, and beside an app in another context loses nothing", async () => {
		const { app, detach } = await opened();
		const seen: boolean[] = [];
		const look = async () => void seen.push(isOpen(app));
		const before = mockApp.opened;
		expect(await app.protectedAccount.inBackground(app.account, look)).toBe(
			true,
		);
		expect([mockApp.opened - before, isOpen(app)]).toEqual([0, true]);
		detach();
		await until(() => !isOpen(app));
		expect(await app.protectedAccount.inBackground(app.account, look)).toBe(
			true,
		);
		expect([mockApp.opened - before, isOpen(app)]).toEqual([1, false]);
		expect(seen).toEqual([true, true]);

		// The app runs in a JS context of its own, and writes while the task runs.
		const other = await startApp(server);
		await attached(other);
		await until(() => isOpen(other));
		const task = await startApp(server);
		const write = () =>
			other.api.expenses.create({
				title: "Secret tea",
				amount: "2",
				currency: "ARS",
				date: "2026-10-06",
			});
		await Promise.all([
			task.protectedAccount.inBackground(task.account, async () => undefined),
			write(),
		]);
		other.again();
		await until(() => other.protectedAccount.lifecycle.status().sync === "ok");
		expect((await titles(other)).sort()).toEqual([
			"Secret lunch",
			"Secret tea",
		]);
	});
});

it("one damaged row never hides the unsent actions around it", async () => {
	const app = await startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(app);
	await app.keySlot.adopt(app.account, accountKeys());
	await until(() => isOpen(app));
	server.online = false;
	const has = async () =>
		(await app.account.store.durable.keys(ACTIONS)).length;
	const at: Record<string, string> = {};
	for (const title of ["Secret one", "Secret two", "Secret three"]) {
		const before = new Set(await app.account.store.durable.keys(ACTIONS));
		await app.api.expenses.create({
			title,
			amount: "1",
			currency: "ARS",
			date: "2026-10-06",
		});
		const [added] = (await app.account.store.durable.keys(ACTIONS)).filter(
			(k) => !before.has(k),
		);
		at[title] = added as string;
	}
	expect(await has()).toBeGreaterThanOrEqual(3);

	// The app is killed, and a page of the file goes bad.
	mockPhone.damage(fileOf(mockPhone, SCOPE), at["Secret two"] as string);
	jest.spyOn(console, "warn").mockImplementation(() => undefined);
	const again = await startApp(server);
	await attached(again);
	await until(() => isOpen(again));
	expect((await titles(again)).sort()).toEqual([
		"Secret lunch",
		"Secret one",
		"Secret three",
	]);
	// The lost one still counts as something only this phone had.
	const { countUnsent } = require("@retrospend/device-sync/action-log");
	const { actionsOf } = require("./open-account") as typeof OpenAccount;
	expect(await countUnsent(actionsOf(again.account))).toBeGreaterThanOrEqual(3);
});

describe("plain copies of an account found protected before its store was named", () => {
	const COPY = `cache:${SCOPE}:home`;
	async function found() {
		const app = await startApp(server);
		await app.account.store.cache.set(COPY, "Secret lunch");
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		return app;
	}

	it("go on a phone without the keys too", async () => {
		const app = await found();
		await attached(app);
		await until(async () => (await app.account.store.cache.get(COPY)) === null);
	});

	it("are gone before the store answers anything", async () => {
		const app = await found();
		await app.keySlot.keepOnly(app.slot);
		await app.keySlot.adopt(app.account, accountKeys());
		let left: string | null = "not looked";
		const store = app.account.store.cache;
		const remove = store.delete;
		store.delete = async (key) => {
			// Longer than an opening takes.
			if (key === COPY) await new Promise((done) => inFullTime(done, 5000));
			await remove(key);
		};
		const { open: handOver } = app.localStore;
		jest.spyOn(app.localStore, "open").mockImplementation((...given) => {
			handOver(...given);
			void store.get(COPY).then((v) => {
				left = v;
			});
		});
		await attached(app);
		await until(() => left !== "not looked");
		expect(left).toBeNull();
	});
});

it("a store that cannot be read is an error, not an action that is gone", async () => {
	const app = await startApp(server);
	const { actionsOf } = require("./open-account") as typeof OpenAccount;
	const { durable, cache } = app.account.store;
	const get = async () => {
		throw new Error("database is locked");
	};
	const store = { durable: { ...durable, get }, cache };
	await expect(
		actionsOf({ ...app.account, store }).get("action:1"),
	).rejects.toThrow("locked");
});

it("hands the store the balance that a word on one is about", async () => {
	const app = await startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(app);
	await app.keySlot.adopt(app.account, accountKeys());
	await until(() => isOpen(app));
	const store = mockApp.store as NonNullable<typeof mockApp.store>;
	const discard = jest
		.spyOn(store, "discard")
		.mockResolvedValueOnce("changed_since");
	const { lifecycle } = app.protectedAccount;
	expect(await lifecycle.discard("m", "check_balance", "1018")).toBe(
		"changed_since",
	);
	expect(discard.mock.calls).toEqual([["m", "check_balance", "1018"]]);
});

it("what a restored server lost is previewed, kept and taken out again, or let go of, by its id and kind", async () => {
	const app = await startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(app);
	await app.keySlot.adopt(app.account, accountKeys());
	const { lifecycle } = app.protectedAccount;
	const isOk = () => lifecycle.status().sync === "ok";
	await until(() => isOpen(app) && isOk());
	const putBack = await server.backup();
	server.requests.length = 0;
	await app.api.expenses.create({
		title: "Secret tea",
		amount: "1",
		currency: "ARS",
		date: "2026-10-06",
	});
	const isStored = () => server.requests.includes("POST /vault/writes");
	await until(() => isStored() && isOk());
	await putBack();
	app.again();
	await until(async () => (await lifecycle.issues()).length > 0);
	const [lost] = await lifecycle.issues();
	const id = lost?.id as string;
	expect(lost?.kind).toBe("set_aside");
	expect(await lifecycle.isPartial()).toBe(false);
	expect(await titles(app)).toEqual(["Secret lunch"]);

	const look = await lifecycle.previewKeep(id);
	expect(look).toMatchObject({
		ok: true,
		diff: { changes: expect.anything() },
	});
	expect(await titles(app)).toEqual(["Secret lunch"]);

	const kept = await lifecycle.retry(id, "set_aside");
	expect(kept).toEqual({ ok: true, undo: expect.any(String) });
	expect(await titles(app)).toContain("Secret tea");
	expect(await lifecycle.undoKeep("nothing")).toMatchObject({
		ok: false,
		detail: "undo_not_valid",
	});
	expect(
		await lifecycle.undoKeep(kept.ok ? (kept.undo as string) : ""),
	).toMatchObject({ ok: true });
	expect(await titles(app)).toEqual(["Secret lunch"]);

	const [again] = await lifecycle.issues();
	const listed = again?.id as string;
	expect(await lifecycle.discard(listed, "refused")).toBe("not_listed");
	expect(await lifecycle.issues()).toHaveLength(1);
	expect(await lifecycle.discard(listed, "set_aside")).toBe("done");
	expect(await lifecycle.issues()).toEqual([]);
	expect(await lifecycle.discard(listed, "set_aside")).toBe("not_listed");
	expect(await lifecycle.retry(listed, "set_aside")).toMatchObject({
		ok: false,
		detail: "not_listed",
	});
	expect(await lifecycle.previewKeep(listed)).toMatchObject({
		ok: false,
		detail: "not_listed",
	});
});
