import type { Receipt } from "@retrospend/device-sync/types";
import type * as ProvePassword from "@/auth/prove-password";
import type * as SqliteStore from "@/data/sqlite-store";
import {
	ACTIONS,
	type App,
	accountKeys,
	attached,
	detachAll,
	everyTestOnASealedPhone,
	isOpen,
	plainRows,
	receiptOf,
	SCOPE,
	sealLunch,
	server,
	startApp,
	titles,
	until,
} from "../../test/protectedPhone";
import type * as EndProtection from "./endProtection";
import type * as KeyHolder from "./key-holder";
import type * as OpenAccount from "./open-account";

// Protection that another phone turned off (test/protectedPhone.ts).

everyTestOnASealedPhone();

describe("protection turned off on another phone", () => {
	const ROWS = `protectedRows:${SCOPE}:record:`;
	const FEED = `protectedRows:${SCOPE}:feed`;
	/** A record as the store holds one that nobody here could read (device-sync, held.ts). */
	const UNREAD = {
		...{ v: 0, s: 1, p: null, bad: "altered" },
		...{ seal: { name: "", seen: [] }, own: null },
	};
	const rowsOf = async (app: App) =>
		(await app.account.store.cache.keys(ROWS)).length;
	const waiting = (app: App) =>
		app.protectedAccount.lifecycle.turnedOffElsewhere();
	const saysOff = (app: App) =>
		app.protectionState.learn(SCOPE, { protection: "OFF" });
	const book = (app: App) =>
		app.api.expenses.create({
			title: "Secret tea",
			amount: "1",
			currency: "ARS",
			date: "2026-10-06",
		});
	/** A phone in use, and a server that ended its period with everything it had. */
	async function ended() {
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => app.protectedAccount.lifecycle.status().sync === "ok");
		server.receipts = [await receiptOf(app)];
		server.protection = "OFF";
		server.before = async (path) => {
			if (path === "/vault/writes") throw new TypeError("no vault");
		};
		await saysOff(app);
		await until(() => waiting(app) !== null);
		return app;
	}
	/** The person confirms, with or without the password. */
	async function confirm(app: App, password = true, how?: { without: true }) {
		if (password)
			jest.spyOn(app.keySlot, "takeProof").mockReturnValueOnce("typed");
		const real = global.fetch;
		global.fetch = server.fetch as typeof fetch;
		try {
			return await app.protectedAccount.lifecycle.sendOn(
				() => undefined,
				new AbortController().signal,
				how,
			);
		} finally {
			global.fetch = real;
		}
	}
	const heavy = () => require("./open-account") as typeof OpenAccount;
	const posts = () => server.requests.filter((r) => r === "POST /expenses");

	it("P47: until the person decides nothing changes: it reads, takes writes and counts them, also after a restart", async () => {
		const app = await ended();
		expect(waiting(app)).toEqual({ unsent: 0, way: "confirm" });
		const rows = await rowsOf(app);
		await book(app);
		await until(() => waiting(app)?.unsent === 1);
		expect((await titles(app)).sort()).toEqual(["Secret lunch", "Secret tea"]);
		detachAll();

		const again = await startApp(server);
		await attached(again);
		await until(() => isOpen(again));
		await saysOff(again);
		await until(() => waiting(again)?.unsent === 1);
		expect(again.protectionState.peek(SCOPE)).toBe("protected");
		expect(await rowsOf(again)).toBe(rows);
		expect(posts()).toEqual([]);
	});

	it("needs the password also with nothing to send, and then the account is an ordinary one", async () => {
		const app = await ended();
		const cleared = () =>
			app.account.store.durable.get(`protection.cleared:${SCOPE}`);
		await until(async () => (await cleared()) !== null);
		expect(await confirm(app, false)).toEqual({
			ok: false,
			reason: "password",
		});
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(await confirm(app)).toEqual({ ok: true });
		expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
		expect(waiting(app)).toBeNull();
		expect(await rowsOf(app)).toBe(0);
		expect(posts()).toEqual([]);
		// Plain copies come back from here on, so the next ON has to clear again.
		expect(await cleared()).toBeNull();
	});

	it("sends what only this phone has, once, before its own copy goes", async () => {
		const app = await ended();
		await book(app);
		const rows = await rowsOf(app);
		let atThePost = 0;
		const { before: earlier } = server;
		server.before = async (path) => {
			await earlier(path);
			if (path === "/expenses") atThePost = await rowsOf(app);
		};
		expect(await confirm(app)).toEqual({ ok: true });
		expect(posts()).toHaveLength(1);
		expect(atThePost).toBe(rows);
		expect(await rowsOf(app)).toBe(0);
	});

	it("does not send again what the phone that ended it had from this one, though this one got no answer", async () => {
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => app.protectedAccount.lifecycle.status().sync === "ok");
		let stored = 0;
		server.after = async (path) => {
			if (path === "/vault/writes") stored++;
			if (stored > 0 && path.startsWith("/vault"))
				throw new TypeError("no answer");
		};
		await book(app);
		await until(() => stored > 0);
		// The other phone pulled it, deleted it and turned protection off.
		server.receipts = [await receiptOf(app, false, undefined, 1)];
		server.protection = "OFF";
		await saysOff(app);
		await until(() => waiting(app)?.unsent === 1);
		expect(await confirm(app)).toEqual({ ok: true });
		expect(posts()).toEqual([]);
	});

	it.each([
		["with one change", 1],
		["with a second one still to send", 2],
	])(
		"P47: turned on again by another phone while the changes go out, %s: it stays protected with its rows and what was not sent",
		async (_, changes) => {
			const app = await ended();
			for (let n = 0; n < changes; n++) await book(app);
			const rows = await rowsOf(app);
			const kept = () => app.account.store.durable.keys(ACTIONS);
			const unsent = await kept();
			expect(unsent.length).toBeGreaterThanOrEqual(changes);
			server.after = async (path) => {
				if (path !== "/expenses") return;
				server.protection = "ON";
				throw { status: 403, code: "protected_account" };
			};
			expect(await confirm(app)).toEqual({ ok: false, reason: "changed" });
			expect(posts()).toHaveLength(1);
			expect(app.protectionState.peek(SCOPE)).toBe("protected");
			expect(await rowsOf(app)).toBe(rows);
			expect(await kept()).toEqual(unsent);
		},
	);

	it("gives nothing up when the proof is gone by the time everything was sent", async () => {
		const app = await ended();
		await book(app);
		const rows = await rowsOf(app);
		const earlier = server.before;
		server.before = async (path) => {
			await earlier(path);
			if (path === "/expenses") server.receipts = [];
		};
		expect(await confirm(app)).toEqual({
			ok: false,
			reason: "server_incomplete",
		});
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(await rowsOf(app)).toBe(rows);
	});

	// ── Without the records that were lost ────────────────────────────────────

	const VAULT = `protected:${SCOPE}:vault`;
	const UNREADABLE = "A".repeat(43);
	const WITHOUT = { without: true } as const;
	/** The phone that turned it off said itself that records were lost. */
	async function endedWithout() {
		const app = await ended();
		server.receipts = [await receiptOf(app, false, "turned-off-incomplete")];
		detachAll();
		const again = await startApp(server);
		await attached(again);
		await until(() => isOpen(again));
		await saysOff(again);
		await until(() => waiting(again)?.way === "accept");
		return again;
	}

	it("a turn-off that left records out sends and drops nothing here until the person said yes to that, also after a restart", async () => {
		const first = await endedWithout();
		await book(first);
		await until(() => waiting(first)?.unsent === 1);
		const rows = await rowsOf(first);
		const refused = { ok: false, reason: "server_incomplete" };
		expect(await confirm(first)).toEqual(refused);
		detachAll();
		const app = await startApp(server);
		await attached(app);
		await until(() => isOpen(app));
		await saysOff(app);
		await until(() => waiting(app)?.unsent === 1);
		expect(await confirm(app)).toEqual(refused);
		expect(await rowsOf(app)).toBe(rows);
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(posts()).toEqual([]);

		expect(await confirm(app, false, WITHOUT)).toEqual({
			ok: false,
			reason: "password",
		});
		expect(await confirm(app, true, WITHOUT)).toEqual({ ok: true });
		expect(posts()).toHaveLength(1);
		expect(await rowsOf(app)).toBe(0);
		expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
	});

	/** A phone in use, whose own upload the one that ended the period did not know of. */
	async function endedLacking() {
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		const isIn = () => app.protectedAccount.lifecycle.status().sync === "ok";
		await until(isIn);
		await book(app);
		await until(async () => isIn() && (await unsentOf(app)) === 0);
		server.receipts = [await receiptOf(app, true)];
		server.before = async (path) => {
			if (path === "/vault/writes") throw new TypeError("no vault");
		};
		return app;
	}
	const unsentOf = (app: App) => heavy().waitingOf(app.account);

	/** What the list says, and whether a choice can only be taken along as a file. The tea is a plain expense, which can be kept (device-sync, plain-expense.ts). */
	const setAside = async (app: App) =>
		(await app.protectedAccount.lifecycle.issues()).flatMap((issue) =>
			issue.kind === "set_aside"
				? [[issue.rows.map(({ mine }) => mine?.title), issue.keeps]]
				: [],
		);

	it("without an upload of this phone: that is told, set aside before anything is sent, and listed when its rows are gone", async () => {
		const app = await endedLacking();
		server.protection = "OFF";
		server.rows = plainRows;
		await saysOff(app);
		await until(() => waiting(app)?.way === "lacking");
		expect(await confirm(app)).toEqual({
			ok: false,
			reason: "server_incomplete",
		});
		await until(() => isOpen(app));
		expect(await setAside(app)).toEqual([]);
		await book(app);
		let atThePost = 0;
		const earlier = server.before;
		server.before = async (path) => {
			await earlier(path);
			if (path === "/expenses")
				atThePost = (
					await app.account.store.durable.keys(`protected:${SCOPE}:aside:`)
				).length;
		};
		expect(await confirm(app, true, WITHOUT)).toEqual({ ok: true });
		expect(atThePost).toBe(1);
		expect(posts()).toHaveLength(1);
		expect(await rowsOf(app)).toBe(0);
		expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
		detachAll();
		const again = await startApp(server);
		await attached(again);
		await until(() => again.protectedAccount.lifecycle.status().issues === 1);
		expect(await setAside(again)).toEqual([[["Secret tea"], undefined]]);
	});

	describe("a plain expense that was set aside, on the account that is ordinary again", () => {
		const DIFF = { changes: [], unchanged: [], unavailable: [] };
		/** Such a phone after a start, and the server's ledger as far as these calls go. */
		async function left() {
			const first = await endedLacking();
			server.protection = "OFF";
			server.rows = plainRows;
			await saysOff(first);
			await until(() => waiting(first)?.way === "lacking");
			expect(await confirm(first, true, WITHOUT)).toEqual({ ok: true });
			detachAll();
			const app = await startApp(server);
			await attached(app);
			const { lifecycle } = app.protectedAccount;
			await until(() => lifecycle.status().issues === 1);
			const [choice] = await lifecycle.issues();
			if (choice?.kind !== "set_aside") throw new Error("Nothing listed");
			const tea = choice.rows[0]?.rowId as string;
			const row = {
				...{ id: tea, kind: "expense", title: "Secret tea" },
				...{ amount: { minor: 100, currency: "ARS" }, rateType: "blue" },
				...{ date: "2026-10-06", categoryId: null, location: null },
				...{ description: null, amortizeOver: null },
				...{ excludeFromAnalytics: false, updatedAt: "2026-10-07T00:00:00Z" },
			};
			let isThere = false;
			server.plain = {
				"/settings": { homeCurrency: "ARS", timeZone: "UTC" },
				"/expenses/preview": DIFF,
				"/expenses": { expense: row, undo: "the server's" },
				[`/expenses/${tea}`]: row,
				"/expenses/undo": { id: tea, redo: "r" },
			};
			server.requests.length = 0;
			server.before = async () => {};
			server.after = async (path) => {
				if (path === `/expenses/${tea}` && !isThere)
					throw { status: 404, code: "not_found" };
				if (path === "/expenses") isThere = true;
				if (path === "/expenses/undo") isThere = false;
			};
			const real = global.fetch;
			global.fetch = server.fetch as typeof fetch;
			return {
				...{ app, lifecycle, id: choice.id, tea },
				end: () => {
					global.fetch = real;
				},
			};
		}
		const personal = () =>
			server.requests.filter((r) => r !== "GET /me" && !r.includes("Bo: "));

		it("is shown by the server's dry run, kept by an ordinary call, and listed again by its undo", async () => {
			const { lifecycle, id, tea, end } = await left();
			try {
				expect(await lifecycle.previewKeep(id)).toEqual({
					ok: true,
					diff: DIFF,
				});
				expect(posts()).toEqual([]);
				const kept = await lifecycle.retry(id, "set_aside");
				expect(kept).toMatchObject({ ok: true, undo: expect.any(String) });
				expect(posts()).toHaveLength(1);
				// The server says that the account is ordinary before anything of it goes.
				expect(server.requests.indexOf("GET /me")).toBeLessThan(
					server.requests.indexOf("POST /expenses"),
				);
				await until(() => lifecycle.status().issues === 0);
				expect(await lifecycle.issues()).toEqual([]);
				// Nothing is left, and the toast can still take it back.
				expect(await lifecycle.undoKeep(kept.undo as string)).toEqual({
					ok: true,
				});
				await until(() => lifecycle.status().issues === 1);
				expect(await lifecycle.issues()).toMatchObject([
					{ kind: "set_aside", rows: [{ rowId: tea }] },
				]);
			} finally {
				end();
			}
		});

		it("offline it stays, and says so without a reason of its own", async () => {
			const { lifecycle, id, end } = await left();
			try {
				server.online = false;
				await expect(lifecycle.previewKeep(id)).rejects.toThrow();
				expect(await lifecycle.retry(id, "set_aside")).toMatchObject({
					ok: false,
					reason: "offline",
				});
				expect(await lifecycle.issues()).toMatchObject([{ id }]);
			} finally {
				server.online = true;
				end();
			}
		});

		it("turned on again meanwhile: nothing of it leaves the phone, and it stays listed", async () => {
			const { app, lifecycle, id, tea, end } = await left();
			try {
				server.protection = "ON";
				const sent = server.bytes.length;
				expect(await lifecycle.retry(id, "set_aside")).toMatchObject({
					ok: false,
				});
				expect(personal().filter((r) => /expenses|settings/.test(r))).toEqual(
					[],
				);
				expect(server.bytes.slice(sent)).not.toContain("Secret tea");
				expect(server.bytes.slice(sent)).not.toContain(tea);
				expect(
					await app.account.store.durable.keys(`protected:${SCOPE}:aside:`),
				).toHaveLength(1);
				// Nor is a token of before good for anything there.
				const token = JSON.stringify({ undo: "x", aside: { rows: [] } });
				expect(await lifecycle.undoKeep(token)).toMatchObject({
					ok: false,
					detail: "locked",
				});
			} finally {
				end();
			}
		});
	});

	it("the same, and the server has no answer when its rows are asked for: everything stays", async () => {
		const app = await endedLacking();
		server.protection = "OFF";
		await saysOff(app);
		await until(() => waiting(app)?.way === "lacking");
		const rows = await rowsOf(app);
		server.before = async (path) => {
			if (path === "/me/protection/rows") throw new TypeError("no answer");
		};
		expect(await confirm(app, true, WITHOUT)).toMatchObject({
			ok: false,
			reason: "offline",
		});
		expect(await rowsOf(app)).toBe(rows);
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
	});

	it("and turned on again since: this phone goes on in the new vault, and what that lacks is set aside", async () => {
		await endedLacking();
		const lacking = server.receipts;
		detachAll();
		await server.dropVault();
		server.before = async () => {};
		await sealLunch(server);
		server.receipts = lacking;
		server.protection = "ON";
		const again = await startApp(server);
		await again.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(again);
		await again.keySlot.adopt(again.account, accountKeys());
		await until(() => waiting(again)?.way === "lackingAgain");
		expect(await confirm(again)).toEqual({ ok: false, reason: "changed" });
		expect(await confirm(again, true, WITHOUT)).toEqual({ ok: true });
		await until(() => again.protectedAccount.lifecycle.status().sync === "ok");
		expect(await titles(again)).toEqual(["Secret lunch"]);
		expect(await setAside(again)).toEqual([[["Secret tea"], undefined]]);
		expect(posts()).toEqual([]);
	});

	it("turned off once more before it pulled anything of the new vault: the password ends it here, and what it still held is set aside", async () => {
		await endedLacking();
		const lacking = server.receipts;
		detachAll();
		await server.dropVault();
		server.before = async () => {};
		await sealLunch(server);
		server.receipts = lacking;
		server.protection = "ON";
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => waiting(app)?.way === "lackingAgain");
		server.before = async (path) => {
			if (path.startsWith("/vault")) throw new TypeError("offline");
		};
		expect(await confirm(app, true, WITHOUT)).toEqual({ ok: true });
		expect(await rowsOf(app)).toBeGreaterThan(0);

		server.protection = "OFF";
		server.rows = plainRows;
		await saysOff(app);
		await until(() => waiting(app)?.way === "confirm");
		expect(waiting(app)).toEqual({ unsent: 0, way: "confirm" });
		// Not without the password, and not when the server's rows can't be read.
		expect(await confirm(app, false)).toEqual({
			ok: false,
			reason: "password",
		});
		const { before: earlier } = server;
		server.before = async (path) => {
			await earlier(path);
			if (path === "/me/protection/rows") throw new TypeError("no answer");
		};
		expect(await confirm(app)).toMatchObject({ ok: false });
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(await rowsOf(app)).toBeGreaterThan(0);
		server.before = earlier;

		expect(await confirm(app)).toEqual({ ok: true });
		expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
		expect(await rowsOf(app)).toBe(0);
		expect(posts()).toEqual([]);
		await until(() => app.protectedAccount.lifecycle.status().issues === 1);
		expect(await setAside(app)).toEqual([[["Secret tea"], undefined]]);
	});

	it("stopped while its copy goes, the next start finishes that", async () => {
		const app = await endedLacking();
		server.protection = "OFF";
		server.rows = plainRows;
		await saysOff(app);
		await until(() => waiting(app)?.way === "lacking");
		const { cache } = app.account.store;
		const real = cache.commit.bind(cache);
		// The store that is told to drop them, whichever part of it goes first.
		jest.spyOn(cache, "commit").mockImplementation(async (entries) => {
			const all = [...entries];
			if (all.some(([key, value]) => key.startsWith(ROWS) && value === null))
				throw new Error("killed");
			return real(all);
		});
		await expect(confirm(app, true, WITHOUT)).rejects.toThrow("killed");
		expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
		detachAll();
		const next = await startApp(server);
		await attached(next);
		expect(await rowsOf(next)).toBeGreaterThan(0);
		expect(await next.protectedAccount.lifecycle.resumable()).toBeNull();
		expect(await rowsOf(next)).toBe(0);
		expect(await setAside(next)).toEqual([[["Secret tea"], undefined]]);
		const part = `protected:${SCOPE}:`;
		const left = await next.account.store.durable.keys(part);
		// The list gives the phone a name when it is read.
		expect(left.map((key) => key.slice(part.length).split(":")[0])).toEqual([
			"aside",
			"phone",
		]);
	});

	it("asks for that proof again before this phone's copy goes, and the word alone is none", async () => {
		const app = await endedWithout();
		await book(app);
		const rows = await rowsOf(app);
		const earlier = server.before;
		server.before = async (path) => {
			await earlier(path);
			if (path === "/expenses") server.receipts = [];
		};
		const refused = { ok: false, reason: "server_incomplete" };
		expect(await confirm(app, true, WITHOUT)).toEqual(refused);
		expect(posts()).toHaveLength(1);
		expect(await rowsOf(app)).toBe(rows);
		expect(await confirm(app, true, WITHOUT)).toEqual(refused);
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
	});

	it("with a receipt nobody can read there is only the way out, and the export still opens the rows", async () => {
		await ended();
		server.receipts = server.receipts.map((r) => ({
			...r,
			tag: UNREADABLE,
		}));
		detachAll();
		const again = await startApp(server);
		await attached(again);
		await until(() => isOpen(again));
		await saysOff(again);
		await until(() => waiting(again)?.way === "leave");
		const out = await again.localStore
			.of(SCOPE)
			?.read({ route: ["phone", "export"], input: undefined });
		expect(out?.ok).toBe(true);
	});

	it("turned on again since: the phone goes on in the new vault with its unsent changes, once the person said yes", async () => {
		const app = await ended();
		await book(app);
		const incomplete = await receiptOf(app, false, "turned-off-incomplete");
		detachAll();
		// Another phone turned it on again, with what the server had.
		await server.dropVault();
		server.before = async () => {};
		await sealLunch(server);
		server.receipts = [incomplete];
		server.protection = "ON";
		const again = await startApp(server);
		await again.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(again);
		await again.keySlot.adopt(again.account, accountKeys());
		await until(() => waiting(again)?.way === "again");
		expect(waiting(again)).toEqual({ unsent: 1, way: "again" });
		expect(await confirm(again)).toEqual({ ok: false, reason: "changed" });
		expect(await confirm(again, true, WITHOUT)).toEqual({ ok: true });
		expect(again.protectionState.peek(SCOPE)).toBe("protected");
		await until(() => again.protectedAccount.lifecycle.status().sync === "ok");
		await until(() => waiting(again) === null);
		expect((await titles(again)).sort()).toEqual([
			"Secret lunch",
			"Secret tea",
		]);
		expect(posts()).toEqual([]);
	});

	it.each([
		["answered", "nothing is held against the server's rows", true],
		["never answered", "what the server lacks is set aside first", false],
	])(
		"this phone turns it off itself, %s: %s, and a change it could not upload any more goes to the server before its copy goes",
		async (_, _what, isAnswered) => {
			const first = await startApp(server);
			await first.protectionState.learn(SCOPE, { protection: "ON" });
			await attached(first);
			await first.keySlot.adopt(first.account, accountKeys());
			await until(
				() => first.protectedAccount.lifecycle.status().sync === "ok",
			);
			server.before = async (path) => {
				if (path === "/vault/writes") throw new TypeError("no vault");
				// The commit.
				if (path === "/me/protection/off") {
					server.protection = "OFF";
					server.receipts = [
						await receiptOf(first, false, "turned-off-incomplete"),
					];
				}
			};
			await book(first);
			const { head } = JSON.parse(
				(await first.account.store.durable.get(VAULT)) as string,
			);
			detachAll();
			await new Promise((r) => setTimeout(r, 200));
			// The head is damaged, and the phone's cache was cleared.
			await server.damage(head);
			const { cache } = first.account.store;
			await cache.commit(
				(await cache.keys("protectedRows:")).map((k): [string, null] => [
					k,
					null,
				]),
			);

			const app = await startApp(server);
			await attached(app);
			const { lifecycle } = app.protectedAccount;
			await until(
				() => app.protectedAccount.lifecycle.status().sync !== "locked",
			);
			const seen = await lifecycle.previewWithout();
			if (!seen.ok) throw new Error(seen.reason);
			expect(seen.preview).toMatchObject({ isUnsure: true, knowsPeriod: true });
			if (!isAnswered)
				server.after = async (path) => {
					if (path === "/me/protection/off")
						throw { status: 502, code: "bad_gateway" };
				};
			// What the screens and the export say of the rows.
			expect(await lifecycle.isPartial()).toBe(true);
			const keptNow = () =>
				app.account.store.cache.keys(`cache:${SCOPE}:kept.`);
			const kept = await keptNow();
			jest.spyOn(app.keySlot, "takeProof").mockReturnValueOnce("typed");
			const real = global.fetch;
			global.fetch = server.fetch as typeof fetch;
			try {
				expect(
					await lifecycle.turnOffWithout(
						seen.preview.digest,
						() => undefined,
						new AbortController().signal,
					),
				).toEqual({ ok: true });
			} finally {
				global.fetch = real;
			}
			expect(posts()).toHaveLength(1);
			expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
			expect(await rowsOf(app)).toBe(0);
			expect(kept).not.toEqual([]);
			expect(await keptNow()).toEqual([]);
			// The fake server shows no rows at all.
			const lost = isAnswered ? 0 : 1;
			await until(() => lifecycle.status().issues === lost);
			expect((await setAside(app)).map(([titles]) => titles)).toEqual(
				isAnswered ? [] : [["Secret lunch"]],
			);
		},
	);

	// ── Signed out and in again since ─────────────────────────────────────────

	const ending = () => require("./endProtection") as typeof EndProtection;
	const offer = (app: App) => ending().offerToEnd(app.account);
	const taxi = "4b0c1f0a-0000-4000-8000-0000000000dd";
	/**
	 * The person signed out, which destroyed the keys and the account's files, and
	 * in again. Turning off left the key set on the server, so the password opened
	 * it. One entry waits in the outbox.
	 */
	async function signedInAnew(app: App) {
		await server.dropVault();
		await app.protectedAccount.letGo();
		const { phoneStore } = require("@/data/sqlite-store") as typeof SqliteStore;
		await phoneStore.destroyAccount(SCOPE);
		await app.keySlot.keepOnly(null);
		detachAll();

		const again = await startApp(server);
		await attached(again);
		await again.keySlot.adopt(again.account, accountKeys());
		await again.api.platform.me();
		await again.outbox.enqueue({
			clientId: taxi,
			entity: "expenses",
			kind: "create",
			targetId: taxi,
			baseVersion: null,
			payload: {
				id: taxi,
				title: "Secret taxi",
				amount: "1",
				currency: "ARS",
				date: "2026-10-06",
			},
		});
		// The ON of before outlived the sign-out.
		expect(again.protectionState.peek(SCOPE)).toBe("protected");
		return again;
	}

	it.each([
		["everything this phone knew", (r: Receipt) => r],
		["what no phone can read", (r: Receipt) => ({ ...r, tag: UNREADABLE })],
	])(
		"with a receipt of %s, the person who signed out and in again ends it with the password",
		async (_, change) => {
			const before = await ended();
			server.receipts = server.receipts.map(change);
			const app = await signedInAnew(before);
			await until(() => waiting(app)?.unsent === 1);
			// The store opens to no write before it knows a vault: what the person
			// writes now stays in the outbox, and never keeps them from the exit.
			await expect(book(app)).rejects.toMatchObject({
				code: "protected_account",
			});
			expect(await offer(app)).toEqual({ waiting: 1 });
			expect(await confirm(app, false)).toEqual({
				ok: false,
				reason: "password",
			});
			expect(app.protectionState.peek(SCOPE)).toBe("protected");
			expect(posts()).toEqual([]);

			expect(await confirm(app)).toEqual({ ok: true });
			expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
			expect(waiting(app)).toBeNull();
			await until(() => posts().length === 1);
			for (let n = 0; n < 2; n++) await app.flush();
			expect(posts()).toHaveLength(1);
		},
	);

	it("a phone that holds its period and its keys gives up nothing without a receipt it can read", async () => {
		const app = await ended();
		server.receipts = server.receipts.map((r) => ({ ...r, tag: UNREADABLE }));
		const rows = await rowsOf(app);
		expect(await offer(app)).toBeNull();
		expect(await ending().endProtectionHere(app.account, "typed")).toBeNull();
		expect(await confirm(app)).toEqual({
			ok: false,
			reason: "server_incomplete",
		});
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(await rowsOf(app)).toBe(rows);
	});

	it("one that left its period by itself and has an unsent change keeps it, and says that only signing out is left", async () => {
		// Asleep while it was turned off and on again elsewhere, with a change of its own.
		const first = await ended();
		await book(first);
		detachAll();
		await server.dropVault();
		server.before = async () => {};
		await sealLunch(server);
		server.protection = "ON";
		// The proof that the old period ended comes, and nothing of the new vault.
		let isProven = false;
		server.before = async (path) => {
			if (isProven && path.startsWith("/vault")) throw new TypeError("offline");
			isProven ||= path === "/me/protection";
		};
		const app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(async () => {
			const text = await app.account.store.durable.get(VAULT);
			return JSON.parse(text ?? "{}").period === undefined;
		});
		expect(await rowsOf(app)).toBe(0);

		// And off again before it saw the new vault.
		server.protection = "OFF";
		await saysOff(app);
		await until(() => waiting(app) !== null);
		expect(waiting(app)).toEqual({ unsent: 1, way: "leave" });
		expect(await offer(app)).toBeNull();
		expect(await confirm(app)).toEqual({
			ok: false,
			reason: "server_incomplete",
		});
		expect(posts()).toEqual([]);
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(
			await app.account.store.durable.keys(`protected:${SCOPE}:action:`),
		).not.toEqual([]);
	});

	/** What makes a phone that signed in anew one that may not end it. */
	const REFUSED: [string, (app: App) => Promise<unknown>][] = [
		[
			"holds a period",
			async (app) =>
				app.account.store.durable.set(VAULT, JSON.stringify({ period: "p" })),
		],
		[
			"holds a record it cannot open",
			async (app) =>
				app.account.store.cache.commit([
					[`${ROWS}r1`, JSON.stringify(UNREAD)],
					// With the position of the pull that brought it, as one commit does.
					[FEED, JSON.stringify({ complete: false, form: 2 })],
				]),
		],
		[
			"heard ON",
			async () => {
				server.protection = "ON";
			},
		],
	];
	it.each(REFUSED)(
		"one that signed in anew and %s is offered nothing and ends nothing",
		async (_, change) => {
			const app = await signedInAnew(await ended());
			await app.protectedAccount.letGo();
			await change(app);
			await app.api.platform.me();
			expect(await offer(app)).toBeNull();
			expect(await ending().endProtectionHere(app.account, "typed")).toBeNull();
			expect(app.protectionState.peek(SCOPE)).toBe("protected");
		},
	);

	it.each(REFUSED)("nor when it %s only after the tap", async (_, change) => {
		const app = await signedInAnew(await ended());
		await app.protectedAccount.letGo();
		expect(await offer(app)).toEqual({ waiting: 1 });
		server.before = async (path) => {
			if (path === "/me") await change(app);
		};
		expect(await ending().endProtectionHere(app.account, "typed")).toBeNull();
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
	});

	it("nor without the password, or when its store cannot be read", async () => {
		const app = await signedInAnew(await ended());
		await app.protectedAccount.letGo();
		expect(await ending().endProtectionHere(app.account, null)).toBeNull();
		const { durable } = app.account.store;
		const { get } = durable;
		jest.spyOn(durable, "get").mockImplementation(async (key) => {
			if (key === VAULT) throw new Error("database is locked");
			return get(key);
		});
		await expect(offer(app)).rejects.toThrow();
		await expect(
			ending().endProtectionHere(app.account, "typed"),
		).rejects.toThrow();
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
	});

	/** The reset deleted the key set; the new password is proved by signing in with what it derives. */
	async function proveNew(app: App) {
		const { provePassword } =
			require("@/auth/prove-password") as typeof ProvePassword;
		server.hasKeys = false;
		const password = "New passphrase 1";
		const real = global.fetch;
		global.fetch = server.fetch as typeof fetch;
		try {
			await expect(
				app.keySlot.unlock(app.account, password, app.api.protection as never),
			).rejects.toMatchObject({ code: "notFound" });
			const proof = await provePassword({
				...app.account,
				password,
				session: {
					signIn: async (email, secret) => {
						server.bytes += email + secret;
						return { status: "signedIn" };
					},
					dropCode: async () => undefined,
				},
			});
			// As the password step of the sheet does (usePasswordCheck.ts).
			const { keyHolderFor } = require("./key-holder") as typeof KeyHolder;
			if (proof.ok) keyHolderFor(app.account).proved(proof.secret);
			expect(server.bytes).not.toContain(password);
			return proof.ok;
		} finally {
			global.fetch = real;
		}
	}

	it("with the key set gone since, the new password proves the person and the changes go out once", async () => {
		const app = await ended();
		await book(app);
		expect(await proveNew(app)).toBe(true);
		expect(await confirm(app, false)).toEqual({ ok: true });
		expect(posts()).toHaveLength(1);
		expect(app.protectionState.peek(SCOPE)).toBe("unprotected");
		// The proof was for that one run.
		expect(app.keySlot.takeProof(app.slot)).toBeNull();
	});

	it("a server that lies about the key set and about OFF gets no typed text, no change and no row", async () => {
		const app = await ended();
		await book(app);
		const rows = await rowsOf(app);
		server.receipts = [];
		expect(await proveNew(app)).toBe(true);
		expect(await confirm(app, false)).toEqual({
			ok: false,
			reason: "server_incomplete",
		});
		expect(posts()).toEqual([]);
		expect(await rowsOf(app)).toBe(rows);
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
	});

	it.each([
		["no proof", false],
		["the receipt of a phone that did not know of all this one knows", true],
	])(
		"the person's confirm alone sends and drops nothing: %s",
		async (_what, incomplete) => {
			const app = await startApp(server);
			await app.protectionState.learn(SCOPE, { protection: "ON" });
			await attached(app);
			await app.keySlot.adopt(app.account, accountKeys());
			await until(() => isOpen(app));
			// An upload of this phone's own, for a receipt to know of or not.
			await book(app);
			await until(() => server.requests.includes("POST /vault/writes"));
			await until(() => app.protectedAccount.lifecycle.status().sync === "ok");
			const rows = `protectedRows:${SCOPE}:record:`;
			const before = await app.account.store.cache.keys(rows);
			expect(before.length).toBeGreaterThan(0);
			server.before = async (path) => {
				if (path === "/vault/writes") throw new TypeError("offline");
			};
			await book(app);
			if (incomplete) server.receipts = [await receiptOf(app, true)];
			server.protection = "OFF";
			await app.protectionState.learn(SCOPE, { protection: "OFF" });
			jest.spyOn(app.keySlot, "takeProof").mockReturnValue("typed");
			const real = global.fetch;
			global.fetch = server.fetch as typeof fetch;
			try {
				expect(
					await app.protectedAccount.lifecycle.sendOn(
						() => undefined,
						new AbortController().signal,
					),
				).toEqual({ ok: false, reason: "server_incomplete" });
				// Not even a change nobody else has: it may build on rows the server lost.
				expect(server.requests).not.toContain("POST /expenses");
			} finally {
				global.fetch = real;
			}
			expect(app.protectionState.peek(SCOPE)).toBe("protected");
			expect(await app.account.store.cache.keys(rows)).toEqual(before);
		},
	);
});
