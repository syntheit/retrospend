import type * as Crypto from "@retrospend/crypto";
import type * as Native from "@/crypto/native";
import type * as SqliteStore from "@/data/sqlite-store";
import type * as Transport from "@/data/transport";
import type * as Queue from "@/features/entry/queue";
import {
	ACTIONS,
	type App,
	accountKeys,
	attached,
	BO,
	detachAll,
	dir,
	everyTestOnASealedPhone,
	isOpen,
	ME,
	mockApp,
	mockKeystore,
	mockPhone,
	mockSession,
	otherServer,
	receiptOf,
	SCOPE,
	sealLunch,
	server,
	startApp,
	titles,
	until,
	wholeRow,
} from "../../test/protectedPhone";
import type * as MadeKeys from "./made-keys";

// Turning protection on and off on this phone, and signing in and out around it
// (test/protectedPhone.ts).

everyTestOnASealedPhone();

describe("a turn-off that was sent and never answered", () => {
	const ROWS = `protectedRows:${SCOPE}:record:`;
	/** The app starts again with the marker such a turn-off leaves, and no connection. */
	async function unanswered() {
		const app = await startApp(server);
		const { markerOf, durablePart } = require("@retrospend/device-account");
		const markerIn = (of: App) =>
			markerOf(durablePart(of.account.store.durable, SCOPE));
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => sync(app) === "ok");
		await markerIn(app).set({ flow: "off", sent: "k" });
		detachAll();
		await until(() => !isOpen(app));
		server.online = false;
		const again = await startApp(server);
		server.requests.length = 0;
		await attached(again);
		await until(() => isOpen(again));
		return { app: again, marker: markerIn(again) };
	}
	const sync = (app: App) => app.protectedAccount.lifecycle.status().sync;
	const count = async (app: App, prefix: string, kind: Kind = "durable") =>
		(await app.account.store[kind].keys(prefix)).length;
	type Kind = "durable" | "cache";
	const tea = {
		title: "Secret tea",
		amount: "1",
		currency: "ARS",
		date: "2026-10-06",
	};
	/** The person presses Save in the composer. */
	const compose = (app: App) => {
		const { saveEntry } = require("@/features/entry/queue") as typeof Queue;
		const { transportFor } = require("@/data/transport") as typeof Transport;
		return saveEntry({
			outbox: app.outbox,
			api: app.api,
			transport: transportFor(app.api),
			write: {
				entity: "expenses",
				label: "Secret tea",
				body: { id: "4b0c1f0a-0000-4000-8000-0000000000bb", ...tea },
			},
		} as never);
	};

	it("shows the rows and changes nothing until the server confirmed a newer head", async () => {
		const { app, marker } = await unanswered();
		expect(sync(app)).toBe("confirming");
		expect(await titles(app)).toEqual(["Secret lunch"]);
		expect(await app.protectedAccount.lifecycle.resumable()).toBeNull();
		// Nor through a decision about an issue.
		const { retry, discard } = app.protectedAccount.lifecycle;
		expect(await retry("i1", "refused")).toMatchObject({
			ok: false,
			detail: "locked",
		});
		await expect(discard("i1", "refused")).rejects.toThrow("locked");
		expect(await app.protectedAccount.lifecycle.undoKeep("any")).toMatchObject({
			ok: false,
			detail: "locked",
		});

		// It says ON, but the commit may still be at work, and no head gets through.
		let refused = 0;
		server.before = async (path) => {
			if (path !== "/vault/writes") return;
			refused++;
			throw new TypeError("Network request failed");
		};
		server.online = true;
		app.again();
		await until(() => refused > 0);
		await new Promise((done) => setTimeout(done, 300));
		expect(sync(app)).toBe("confirming");
		expect(await marker.get()).not.toBeNull();
		await expect(app.api.expenses.create(tea)).rejects.toMatchObject({
			code: "protected_account",
		});

		server.before = async () => {};
		app.again();
		await until(() => sync(app) === "ok");
		expect(await marker.get()).toBeNull();
		await app.api.expenses.create(tea);
		expect((await titles(app)).sort()).toEqual(["Secret lunch", "Secret tea"]);
	});

	it("a new expense waits visibly on the phone and is booked once when the phone goes on; an edit, a delete and a budget move say at once that they were not made", async () => {
		const { app } = await unanswered();
		const kept = await count(app, ACTIONS);
		expect(await compose(app)).toMatchObject({ status: "queued" });
		expect(await app.outbox.pending()).toHaveLength(1);

		const [lunch] = (await app.api.expenses.list({ limit: 1 })).items;
		const { saveExpenseEdit } =
			require("@/features/entry/edit") as typeof import("@/features/entry/edit");
		expect(
			await saveExpenseEdit(
				app.api,
				{
					entity: "expenses",
					label: "x",
					body: { ...tea, id: lunch?.id },
				} as never,
				"5b0c1f0a-0000-4000-8000-0000000000b1",
			),
		).toEqual({ status: "refused" });
		const { runDelete } =
			require("@/features/entry/deleteEntry") as typeof import("@/features/entry/deleteEntry");
		expect(
			await runDelete(
				app.api,
				{ id: lunch?.id as string, shared: false } as never,
				"5b0c1f0a-0000-4000-8000-0000000000b2",
			),
		).toEqual({ status: "refused" });
		await expect(
			app.api.budget.move({
				id: "5b0c1f0a-0000-4000-8000-0000000000b3",
				from: null,
				to: "e1",
				amount: "1",
			} as never),
		).rejects.toMatchObject({ code: "protected_account" });
		expect(await titles(app)).toEqual(["Secret lunch"]);
		expect(await count(app, ACTIONS)).toBe(kept);
		expect(server.bytes).not.toContain("Secret");

		server.online = true;
		app.again();
		await until(async () => (await app.outbox.all()).length === 0);
		await until(() => sync(app) === "ok");
		expect((await titles(app)).sort()).toEqual(["Secret lunch", "Secret tea"]);
	});

	it("one refused for its password while the server took no newer head: protection is on, the rows show, a new expense waits, and the phone goes on once a head gets through", async () => {
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => sync(app) === "ok");
		let isRefused = false;
		server.after = async (path) => {
			if (path === "/me/protection/off") {
				isRefused = true;
				throw { status: 400, code: "wrong_password" };
			}
			if (isRefused && path === "/sync/shared-rows")
				throw { status: 429, code: "rate_limited" };
		};
		jest.spyOn(app.keySlot, "takeProof").mockReturnValueOnce("typed");
		const real = global.fetch;
		global.fetch = server.fetch as typeof fetch;
		const { lifecycle } = app.protectedAccount;
		try {
			expect(
				await lifecycle.turnOff(() => undefined, new AbortController().signal),
			).toEqual({ ok: false, reason: "password" });
		} finally {
			global.fetch = real;
		}
		await until(() => isOpen(app));
		expect(sync(app)).toBe("confirming");
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(await lifecycle.resumable()).toBeNull();
		expect(await titles(app)).toEqual(["Secret lunch"]);
		expect(await compose(app)).toMatchObject({ status: "queued" });

		server.after = async () => {};
		app.again();
		await until(() => sync(app) === "ok");
		await until(async () => (await app.outbox.all()).length === 0);
		expect((await titles(app)).sort()).toEqual(["Secret lunch", "Secret tea"]);
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(server.requests).not.toContain("POST /expenses");
		expect(server.bytes).not.toContain("Secret tea");
	});

	it("gives the rows up once the server proves that it has them, and what waited goes to it once", async () => {
		const { app } = await unanswered();
		await compose(app);
		server.receipts = [await receiptOf(app)];
		server.protection = "OFF";
		server.online = true;
		app.again();
		await until(async () => (await count(app, ROWS, "cache")) === 0);
		await until(
			() => app.protectionState.peek(SCOPE) === "unprotected" && !isOpen(app),
		);
		expect(await count(app, "protected:")).toBe(0);
		expect(await count(app, "protectedNotes:", "cache")).toBe(0);
		await until(async () => (await app.outbox.all()).length === 0);
		expect(server.requests.filter((r) => r === "POST /expenses")).toHaveLength(
			1,
		);
	});

	it.each([
		["on", "it did not happen"],
		["off", "it did"],
	])(
		"leaves the app on the screen it is on while it settles: %s, %s",
		async (end) => {
			const { app } = await unanswered();
			if (end === "off") {
				server.receipts = [await receiptOf(app)];
				server.protection = "OFF";
			}
			const covered: boolean[] = [];
			const { isOpening, subscribe } = app.protectedAccount;
			// The app's root shows nothing of a protected account that is opening (useLock).
			const look = () =>
				covered.push(
					app.protectionState.peek(SCOPE) === "protected" &&
						isOpening(app.account),
				);
			subscribe(look);
			server.online = true;
			app.again();
			await until(() =>
				end === "on"
					? sync(app) === "ok"
					: app.protectionState.peek(SCOPE) === "unprotected",
			);
			await until(() => isOpen(app) === (end === "on"));
			expect(covered.length).toBeGreaterThan(0);
			expect(covered).not.toContain(true);
			// And only for that: an account that opens later is covered as ever.
			expect(isOpening(app.account)).toBe(end === "off");
		},
	);

	it("gives up nothing and stays as it is when the server says OFF without a proof", async () => {
		const { app, marker } = await unanswered();
		const rows = await count(app, ROWS, "cache");
		server.protection = "OFF";
		server.online = true;
		app.again();
		await until(
			() => app.protectedAccount.lifecycle.turnedOffElsewhere() !== null,
		);
		await new Promise((done) => setTimeout(done, 300));
		expect(sync(app)).toBe("confirming");
		expect(await marker.get()).not.toBeNull();
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(await count(app, ROWS, "cache")).toBe(rows);
		expect(await titles(app)).toEqual(["Secret lunch"]);
	});
});

it("rows a turn-off left on the server are asked away when the store opens, and again until the server answers", async () => {
	const app = await startApp(server);
	const mark = `protected:${SCOPE}:staged`;
	await app.account.store.durable.set(mark, "1");
	const isMarked = async () =>
		(await app.account.store.durable.get(mark)) !== null;
	const asked = () =>
		server.requests.filter((r) => r === "DELETE /me/protection/off/rows");
	server.before = async (path) => {
		if (path.endsWith("/off/rows"))
			throw new TypeError("Network request failed");
	};
	await app.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(app);
	await app.keySlot.adopt(app.account, accountKeys());
	await until(() => asked().length === 1);
	await until(() => isOpen(app));
	expect(await isMarked()).toBe(true);

	server.before = async () => {};
	app.again();
	await until(async () => !(await isMarked()));
	expect(asked()).toHaveLength(2);
	// And nothing more is asked once it was answered.
	app.again();
	await new Promise((done) => setTimeout(done, 300));
	expect(asked()).toHaveLength(2);
});

describe("another person signs in while the rows go back", () => {
	const STAGE = "POST /me/protection/off/rows";
	async function turningOff(then: (detach: () => void) => void) {
		await otherServer();
		const more = Array.from({ length: 300 }, (_, i) =>
			wholeRow("Category", {
				id: `4b0c1f0a-0000-4000-8000-${String(i).padStart(12, "0")}`,
				userId: ME,
				name: `Ana's ${i}`,
				kind: "EXPENSE",
				color: "red",
			}),
		);
		await sealLunch(server, more);
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		const detach = await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => isOpen(app));
		jest.spyOn(app.keySlot, "takeProof").mockReturnValue("typed");
		server.requests.length = 0;
		let pages = 0;
		server.before = async (path) => {
			if (!path.endsWith("/off/rows") || server.requests.at(-1) !== STAGE)
				return;
			if (++pages === 1) then(detach);
		};
		const end = await app.protectedAccount.lifecycle.turnOff?.(
			() => undefined,
			new AbortController().signal,
		);
		const isMarked =
			(await app.account.store.durable.get(`protected:${SCOPE}:staged`)) !==
			null;
		return { end, isMarked };
	}

	it.each([
		["the token is Bo's already", { token: "bo" }, false],
		["the app shows Bo", { token: "bo", meId: BO }, true],
	])(
		"no row of Ana's leaves any more once %s, and her phone remembers those that did",
		async (_when, next, isFollowed) => {
			const { end, isMarked } = await turningOff((detach) => {
				Object.assign(mockSession, next);
				if (isFollowed) detach();
			});
			expect(end?.ok).toBe(false);
			expect(server.requests.filter((r) => r === STAGE)).toHaveLength(1);
			expect(
				server.requests.filter((r) => r.startsWith("Bo: ") && !/\/me$/.test(r)),
			).toEqual([]);
			expect(isMarked).toBe(true);
		},
	);

	it("not even before the app has let go of Ana", async () => {
		await turningOff(() => {
			Object.assign(mockSession, { token: "bo", meId: BO });
		});
		expect(server.requests.filter((r) => r.endsWith(STAGE))).toEqual([STAGE]);
	});

	it("and all of them do when nobody does", async () => {
		await turningOff(() => undefined);
		expect(server.requests.filter((r) => r === STAGE)).toHaveLength(2);
	});
});

describe("a sign-out", () => {
	it("ends the store before the account's own does: a sync in flight writes nothing into the files of the next sign-in", async () => {
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		const detach = await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => app.protectedAccount.lifecycle.status().sync === "ok");

		let arrived = () => {};
		const held = new Promise<void>((done) => {
			arrived = done;
		});
		let asked = false;
		server.before = async (path) => {
			if (path !== "/vault/changes") return;
			asked = true;
			await held;
		};
		app.again();
		await until(() => asked);
		await app.protectedAccount.letGo();
		expect(isOpen(app)).toBe(false);
		const { phoneStore } = require("@/data/sqlite-store") as typeof SqliteStore;
		await phoneStore.destroyAccount(SCOPE);
		detach();

		// The same person signs in again.
		const next = await phoneStore.createAccount(SCOPE);
		server.before = async () => {};
		arrived();
		await new Promise((done) => setTimeout(done, 500));
		expect(await next.durable.keys("")).toEqual([]);
		expect(await next.cache.keys("")).toEqual([]);
	});

	it("that does not happen opens it again", async () => {
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => isOpen(app));
		const goOn = await app.protectedAccount.letGo();
		expect(isOpen(app)).toBe(false);
		goOn();
		await until(() => isOpen(app));
	});
});

describe("the password's proof", () => {
	const PASSWORD = "Old passphrase 1";
	afterEach(() => {
		mockApp.switchOn = null;
		jest.useRealTimers();
	});

	/** An unprotected account with keys, whose person just typed the password. */
	async function typed() {
		const { prepareKeys } = require("@retrospend/crypto/client");
		const { ARGON2_FLOOR } = require("@retrospend/crypto");
		server.protection = "OFF";
		const app = await startApp(server);
		const { getPrimitives } = require("@/crypto/native") as typeof Native;
		const made = await prepareKeys(
			{ primitives: getPrimitives },
			{ userId: ME },
			{ params: ARGON2_FLOOR },
		);
		const { body } = await made.withPassword(PASSWORD);
		made.wipe();
		const set = {
			createdAt: "2026-12-24T10:00:00.000Z",
			version: 1,
			kdf: body.kdf,
		};
		const protection = {
			keys: async () => set,
			openKeys: async () => ({
				...set,
				publicKey: body.publicKey,
				wraps: body.wraps,
			}),
		};
		await app.protectionState.learn(SCOPE, { protection: "OFF" });
		const detach = await attached(app);
		jest.useFakeTimers({ advanceTimers: true });
		const type = () =>
			app.keySlot.unlock(app.account, PASSWORD, protection as never);
		await type();
		return { app, detach, type, authKey: body.authKey as string };
	}
	const turnOn = (app: App, stop = new AbortController()) =>
		app.protectedAccount.lifecycle.turnOn(() => undefined, stop.signal);
	const FAILED = { ok: false, reason: "failed" } as const;

	it("is there at the end of a run that takes ten minutes, works for one run, and is nowhere afterwards", async () => {
		const { app, type, authKey } = await typed();
		const proofs: (string | null)[] = [];
		mockApp.switchOn = async (_account, asked) => {
			jest.advanceTimersByTime(10 * 60_000);
			proofs.push(asked.authKey);
			return FAILED;
		};
		expect(await turnOn(app)).toEqual(FAILED);
		expect(await turnOn(app)).toEqual(FAILED);
		expect(proofs).toEqual([authKey, null]);

		// Typed and not used: gone a minute later.
		await type();
		jest.advanceTimersByTime(61_000);
		expect(app.keySlot.takeProof(app.slot)).toBeNull();

		const { inspect } =
			jest.requireActual<typeof import("node:util")>("node:util");
		const { readdirSync, readFileSync } =
			jest.requireActual<typeof import("node:fs")>("node:fs");
		const places = [
			inspect([app.keySlot, app.protectedAccount, app.protectionState], {
				depth: 12,
				showHidden: true,
			}),
			JSON.stringify([...mockKeystore]),
			JSON.stringify([...mockPhone.secrets.values]),
			// The fake cipher writes what it is given.
			...readdirSync(dir).map((f) => readFileSync(`${dir}/${f}`, "latin1")),
		].join();
		expect(places).toContain("retrospend.protection.keys");
		for (const secret of [authKey, PASSWORD])
			expect(places).not.toContain(secret);
	});

	it("P36: turning on does not start for an account whose keys were never saved: nothing is read or sent", async () => {
		server.protection = "OFF";
		let app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "OFF" });
		await attached(app);
		server.requests.length = 0;
		// No key set, so no password can be proved either.
		expect(await turnOn(app)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "password",
		});
		// A key that is made and shown, and never confirmed, is none.
		const { prepareKeys } = require("@retrospend/crypto/client");
		const { ARGON2_FLOOR } = require("@retrospend/crypto");
		const { getPrimitives } = require("@/crypto/native") as typeof Native;
		await prepareKeys(
			{ primitives: getPrimitives },
			{ userId: ME },
			{ params: ARGON2_FLOOR },
		);
		expect(await turnOn(app)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "password",
		});
		app = await startApp(server);
		await attached(app);
		expect(app.keySlot.current(app.slot)).toBeNull();
		expect(await turnOn(app)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "password",
		});
		jest.spyOn(app.keySlot, "takeProof").mockReturnValue("typed");
		expect(await turnOn(app)).toMatchObject({ ok: false, detail: "locked" });
		expect(server.requests.filter((r) => r !== "GET /me")).toEqual([]);
	});

	it("is asked for again without one, and a sign-out stops the run that holds it", async () => {
		const { app, detach } = await typed();
		app.keySlot.takeProof(app.slot);
		expect(await turnOn(app)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "password",
		});

		let stopped = false;
		mockApp.switchOn = async (_account, { signal }) => {
			detach();
			stopped = signal.aborted;
			return FAILED;
		};
		await turnOn(app);
		expect(stopped).toBe(true);
	});

	it("how it ended is there before the store opens again, and the app stays on the screen all the while", async () => {
		const { app } = await typed();
		mockApp.switchOn = async () => ({ ok: true });
		let goOn = () => {};
		const pulled = new Promise<void>((done) => {
			goOn = done;
		});
		server.before = async (path) => {
			if (path === "/vault/changes") await pulled;
		};
		const covered: boolean[] = [];
		const { isOpening, subscribe } = app.protectedAccount;
		subscribe(() => covered.push(isOpening(app.account)));
		expect(await turnOn(app)).toEqual({ ok: true });
		expect(isOpen(app)).toBe(false);
		expect(isOpening(app.account)).toBe(false);
		goOn();
		await until(() => isOpen(app));
		expect(covered.length).toBeGreaterThan(0);
		expect(covered).not.toContain(true);
	});

	it("while a switch runs a background task ends at once, with nothing opened", async () => {
		const { app } = await typed();
		let ended: unknown;
		mockApp.switchOn = async (account) => {
			// The commit went through, and the phone just heard so.
			await app.protectionState.learn(SCOPE, { protection: "ON" });
			ended = await Promise.race([
				app.protectedAccount.inBackground(account as never, async () => {}),
				new Promise((done) => setTimeout(() => done("waits"), 500)),
			]);
			return FAILED;
		};
		await turnOn(app);
		expect(ended).toBe(false);
	});
});

it("a switch the app stopped right after is finished at the next look, and one that was under way is offered again", async () => {
	const app = await startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(app);
	const { durablePart, markerOf } = require("@retrospend/device-account");
	const marker = markerOf(durablePart(app.account.store.durable, SCOPE));
	const { resumable, unsettled } = app.protectedAccount.lifecycle;
	expect(await resumable()).toBeNull();
	// Only a commit that was sent and has not happened here may still land.
	expect(await unsettled()).toBeNull();
	await marker.set({ flow: "off", sent: "k" });
	expect(await unsettled()).toBe("off");
	await marker.set({ flow: "on", sent: "k" });
	expect(await unsettled()).toBeNull();
	await marker.set({ flow: "off" });
	expect(await unsettled()).toBeNull();
	expect(await resumable()).toBe("off");
	await marker.set({ flow: "on", sent: "k" });
	expect(await resumable()).toBeNull();
	expect(await marker.get()).toBeNull();
	detachAll();
	await expect(unsettled()).rejects.toThrow("Nobody is signed in");
});

it("keys that protection was on with are not unfinished, also when it went on unheard and off again", async () => {
	const app = await startApp(server);
	const { isSetupOpen, noteSetup } = require("./made-keys") as typeof MadeKeys;
	const made = { publicKey: "A", createdAt: "2026-12-24T10:00:00.000Z" };
	await noteSetup(app.account, made);
	// Its turn-off went through, and the app has not looked since.
	await app.protectionState.learn(SCOPE, { protection: "OFF" });
	await attached(app);
	const { durablePart, markerOf } = require("@retrospend/device-account");
	const marker = markerOf(durablePart(app.account.store.durable, SCOPE));
	expect(await app.protectedAccount.lifecycle.resumable()).toBeNull();
	expect(await isSetupOpen(app.account, made)).toBe(true);
	await marker.set({ flow: "off" });
	expect(await app.protectedAccount.lifecycle.resumable()).toBeNull();
	expect(await isSetupOpen(app.account, made)).toBe(false);
});

describe("turning on with keys that somebody else may have made", () => {
	/** An account that is not protected, with this phone's record of the set it made. */
	async function ready(made: (keys: ReturnType<typeof accountKeys>) => object) {
		await otherServer();
		server.protection = "OFF";
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "OFF" });
		await attached(app);
		const { rememberMadeSet } = require("./made-keys") as typeof MadeKeys;
		const { toBase64Url } = require("@retrospend/crypto") as typeof Crypto;
		const keys = accountKeys();
		const own = {
			publicKey: toBase64Url(keys.publicKey),
			createdAt: keys.createdAt,
		};
		const record = { ...own, ...made(keys) };
		if (record.publicKey) await rememberMadeSet(app.account, record);
		await app.keySlot.adopt(app.account, keys);
		jest.spyOn(app.keySlot, "takeProof").mockReturnValue("typed");
		server.requests.length = 0;
		return app;
	}
	const turnOn = (app: App) =>
		app.protectedAccount.lifecycle.turnOn(
			() => undefined,
			new AbortController().signal,
		);
	const uploads = () =>
		server.requests.filter((r) => r === "POST /vault/writes").length;

	it("seals with the set this phone made", async () => {
		const app = await ready(() => ({}));
		await turnOn(app);
		expect(uploads()).toBeGreaterThan(0);
	});

	it.each([
		["no record", { publicKey: "" }],
		["the record of another set", { publicKey: "A".repeat(43) }],
		[
			"the record of a set of another date",
			{ createdAt: "2026-12-23T10:00:00.000Z" },
		],
	])("reads and seals nothing with %s", async (_, over) => {
		const app = await ready(() => over);
		expect(await turnOn(app)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "foreign_keys",
		});
		expect(uploads()).toBe(0);
		expect(server.requests).not.toContain("GET /me/protection/rows");
		expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
	});

	it("seals nothing when the keys become another set's during the run", async () => {
		const app = await ready(() => ({}));
		const others = {
			...accountKeys(),
			createdAt: "2026-12-25T10:00:00.000Z",
			publicKey: new Uint8Array(32).fill(5),
			accountKey: new Uint8Array(32).fill(6),
		};
		server.before = async (path) => {
			if (path === "/me/protection/rows")
				await app.keySlot.adopt(app.account, others);
		};
		expect(await turnOn(app)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "foreign_keys",
		});
		expect(uploads()).toBe(0);
	});

	it("seals nothing with keys that come in while the vault is emptied", async () => {
		const app = await ready(() => ({}));
		server.before = async (path) => {
			if (path === "/vault")
				await app.keySlot.adopt(app.account, {
					...accountKeys(),
					createdAt: "2026-12-25T10:00:00.000Z",
					publicKey: new Uint8Array(32).fill(5),
				});
		};
		expect((await turnOn(app)).ok).toBe(false);
		expect(uploads()).toBe(0);
	});

	describe("and a turn-on of an earlier start that got no answer", () => {
		/** What the app before this one kept of it, too. */
		const SENT = {
			flow: "on",
			sent: "k",
			head: 1,
			salt: "oKGio6SlpqeoqaqrrK2urw",
		};
		const empties = () =>
			server.requests.filter((r) => r === "DELETE /vault").length;
		async function left(made: Parameters<typeof ready>[0] = () => ({})) {
			const app = await ready(made);
			const { durablePart, markerOf } = require("@retrospend/device-account");
			const marker = markerOf(durablePart(app.account.store.durable, SCOPE));
			await marker.set(SENT);
			return { app, marker, life: app.protectedAccount.lifecycle };
		}

		it("is settled by an emptied vault, and turns nothing on", async () => {
			const { app, marker, life } = await left();
			expect(await life.unsettled()).toBe("on");
			expect(await life.settle()).toBe("settled");
			expect(empties()).toBe(1);
			expect(uploads()).toBe(0);
			expect(server.requests).not.toContain("POST /me/protection/on");
			expect(await marker.get()).toBeNull();
			expect(await life.unsettled()).toBeNull();
			expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
		});

		it("is settled whoever has keys: none here, or somebody else's", async () => {
			const none = await left();
			await none.app.keySlot.wipe(none.app.slot);
			expect(await none.life.settle()).toBe("settled");
			expect(await none.marker.get()).toBeNull();

			const others = await left(() => ({
				createdAt: "2026-12-23T10:00:00.000Z",
			}));
			expect(await others.life.settle()).toBe("settled");
			expect(await others.marker.get()).toBeNull();
			expect(uploads()).toBe(0);
		});

		it("that landed is followed at the next start, and the vault is whole", async () => {
			const { app, marker, life } = await left();
			const record = { id: "a", collectionId: "c", entity: 1, version: 1 };
			await server.fill([{ ...record, ciphertext: "AQE", deletedAt: null }]);
			server.protection = "ON";
			expect(await life.settle()).toBe("settled");
			expect(await marker.get()).toEqual(SENT);
			expect(await server.records()).toHaveLength(1);
			await app.protectionState.learn(SCOPE, { protection: "ON" });
			expect(await life.unsettled()).toBeNull();
			expect(await life.resumable()).toBeNull();
			expect(await marker.get()).toBeNull();
		});

		it("holds up a turn-on that is asked for meanwhile, so its own marker stays", async () => {
			const { app, marker, life } = await left();
			const seen: unknown[] = [];
			mockApp.switchOn = async () => {
				seen.push(await marker.get());
				await marker.set({ flow: "on", sent: "mine" });
				return { ok: false, reason: "offline" };
			};
			const looking = new Promise<void>((there) => {
				server.before = async (path) => {
					if (path === "/vault") there();
				};
			});
			const settling = life.settle();
			await looking;
			await turnOn(app);
			expect(await settling).toBe("settled");
			mockApp.switchOn = null;
			expect(seen).toEqual([null]);
			expect(await marker.get()).toMatchObject({ sent: "mine" });
		});

		it("is left alone while a switch is under way, and says retry with no connection", async () => {
			const { app, marker, life } = await left();
			let during: unknown;
			mockApp.switchOn = async () => {
				void life.settle().then((end) => {
					during = end;
				});
				return { ok: false, reason: "offline" };
			};
			await turnOn(app);
			mockApp.switchOn = null;
			await until(() => during !== undefined);
			server.online = false;
			await marker.set(SENT);
			expect(await life.settle()).toBe("retry");
			expect(await marker.get()).toEqual(SENT);
		});
	});
});
