import {
	type RecordModel,
	recordSpec,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import type { VaultWritesDto } from "@retrospend/api-contract/vault";
import type * as AccountApi from "@/auth/account-api";
import type * as Native from "@/crypto/native";
import type * as OutboxModule from "@/data/outbox";
import type * as SqliteStore from "@/data/sqlite-store";
import type * as Transport from "@/data/transport";
import type * as Queue from "@/features/entry/queue";
import type * as PollAccount from "@/push/pollAccount";
import { memoryBackend } from "../../../../packages/device-sync/test/memory-vault";
import { cipherFake } from "../../test/cipherFake";
import { removeDir, tempDir } from "../../test/nodeSqlite";
import type * as KeyHolder from "./key-holder";
import type * as Lifecycle from "./lifecycle";
import type * as LocalStore from "./local-store";
import type * as OpenAccount from "./open-account";
import type * as State from "./state";

// The app's own path to a protected store, for real: the state's owner, the
// key holder, the client factory, the outbox, the encrypted files, the crypto,
// device-sync and the server's code in the bundle. The server is a vault in
// memory and a few plain answers, and it writes down every byte it gets. A
// new start of the app is a new set of modules over the same disk and keystore.

const BASE = "https://money.example.test";
const ME = "cuser0000000000000000000a";
const SCOPE = `${BASE}|${ME}`;
const ACTIONS = `protected:${SCOPE}:action:`;

let mockPhone: ReturnType<typeof cipherFake>;
const mockKeystore = new Map<string, string>();
let mockHeavyLoads = 0;
let mockOpened = 0;
/** The store's file cannot be opened. */
let mockOpenFails = false;
/** Stands in for a whole turn-on when a test sets it. */
let mockSwitch: typeof OpenAccount.switchOn | null = null;

jest.mock("./open-account", () => {
	mockHeavyLoads++;
	const actual = jest.requireActual<typeof OpenAccount>("./open-account");
	return {
		...actual,
		openAccount: (...given: Parameters<typeof actual.openAccount>) => {
			mockOpened++;
			if (mockOpenFails) return Promise.reject(new Error("no file"));
			return actual.openAccount(...given);
		},
		switchOn: (...given: Parameters<typeof actual.switchOn>) =>
			(mockSwitch ?? actual.switchOn)(...given),
	};
});
/** What the server shows of this period's end, and whether the head can be raised. */
const mockProof = { found: false, raised: true };
jest.mock("./receipts", () => ({
	receiptsHere: { make: async () => null, found: async () => mockProof.found },
	raiseHead: async () => {
		if (!mockProof.raised) throw new TypeError("Network request failed");
	},
}));
jest.mock("react-native-libsodium", () => {
	const box: Record<string, unknown> = { __esModule: true };
	box.ready = require("@retrospend/crypto/web")
		.loadWebSodium()
		.then((sodium: object) => Object.assign(box, sodium));
	return box;
});
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async (k: string) => mockKeystore.get(k) ?? null,
		setItemAsync: async (k: string, v: string) => void mockKeystore.set(k, v),
		deleteItemAsync: async (k: string) => void mockKeystore.delete(k),
	},
}));
const mockSecrets = {
	get: (n: string) => mockPhone.deps.secrets.get(n),
	set: (n: string, v: string) => mockPhone.deps.secrets.set(n, v),
	delete: (n: string) => mockPhone.deps.secrets.delete(n),
};
jest.mock("@/data/engine-db/app-deps", () => ({
	appOpenDeps: () => ({
		secrets: mockSecrets,
		random: (n: number) => mockPhone.deps.random(n),
		openFile: (n: string) => mockPhone.deps.openFile(n),
		deleteFile: (n: string) => mockPhone.deps.deleteFile(n),
		log: () => undefined,
	}),
}));
jest.mock("@/data/engine-db/keystore", () => ({ keystore: mockSecrets }));
jest.mock("@/data/engine-db/expo-driver", () => ({
	deleteExpoFile: (n: string) => mockPhone.deps.deleteFile(n),
}));
jest.mock("expo-crypto", () => {
	const { randomBytes, randomUUID } =
		jest.requireActual<typeof import("node:crypto")>("node:crypto");
	return {
		randomUUID,
		getRandomBytesAsync: async (n: number) => new Uint8Array(randomBytes(n)),
	};
});
jest.mock("expo-localization", () => ({
	getCalendars: () => [{ timeZone: "UTC" }],
	getLocales: () => [{ languageTag: "en", languageCode: "en" }],
}));
jest.mock("@/auth/token-store", () => ({
	createTokenStore: () => ({ get: async () => "token" }),
}));
jest.mock("@/push/apns", () => ({
	apns: { supported: false, schedule: async () => undefined },
}));
jest.setTimeout(120_000);

const user = {
	id: ME,
	name: "Ana",
	username: "ana",
	homeCurrency: "ARS",
	defaultCurrency: "ARS",
	timeZone: "UTC",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};
const RATE = {
	id: "crate0000000000000000000a",
	currency: "ARS",
	type: "blue",
	date: "2026-10-01T00:00:00.000Z",
	unitsPerUsd: "1500",
	updatedAt: "2026-10-01T00:00:00.000Z",
};

/** The server: what it answers, and every byte it was sent. */
async function newServer() {
	const { vault } = await memoryBackend();
	const self = {
		protection: "ON" as "ON" | "OFF",
		online: true,
		events: [] as object[],
		requests: [] as string[],
		/** Runs before a request is answered. */
		before: async (_path: string) => {},
		bytes: "",
		vault,
		async fetch(input: RequestInfo | URL, init?: RequestInit) {
			if (!self.online) throw new TypeError("Network request failed");
			const request = new Request(input, init);
			const url = new URL(request.url);
			const path = url.pathname.replace("/api/v1", "");
			const body = await request.text();
			self.requests.push(`${request.method} ${path}`);
			self.bytes += request.url + body;
			await self.before(path);
			const answer = async () => {
				switch (path) {
					case "/me":
						return { id: ME, protection: self.protection };
					case "/vault/changes":
						return vault.changes({
							cursor: url.searchParams.get("cursor") ?? undefined,
						});
					case "/vault/writes":
						return vault.writes(JSON.parse(body) as VaultWritesDto);
					case "/sync/shared-rows":
						return { rows: [{ table: "User", row: user }] };
					case "/rates/daily":
						return { asOf: RATE.updatedAt, rates: [RATE] };
					case "/events":
						return { items: self.events, cursor: "c", hasMore: false };
					case "/notifications/preferences":
						return { preferences: [] };
					default:
						return {};
				}
			};
			try {
				return Response.json(await answer(), {
					headers: { date: new Date().toUTCString() },
				});
			} catch (error) {
				const { status, code } = error as { status: number; code: string };
				return Response.json(
					{ type: "x", title: code, status, code },
					{ status },
				);
			}
		},
	};
	return self;
}
type Server = Awaited<ReturnType<typeof newServer>>;

const accountKeys = () => ({
	createdAt: "2026-12-24T10:00:00.000Z",
	publicKey: new Uint8Array(32).fill(1),
	accountKey: new Uint8Array(32).fill(2),
	collectionKeys: [
		{ keyId: new Uint8Array(16).fill(7), key: new Uint8Array(32).fill(9) },
	],
});

/** The app starts: nothing of an earlier run is in memory. */
function startApp(server: Server) {
	jest.resetModules();
	const { createAccountApi } =
		require("@/auth/account-api") as typeof AccountApi;
	const { createOutbox } = require("@/data/outbox") as typeof OutboxModule;
	const { createSqliteStore } =
		require("@/data/sqlite-store") as typeof SqliteStore;
	const { keySlot, idOf } = require("./key-holder") as typeof KeyHolder;
	const { protectedAccount } = require("./lifecycle") as typeof Lifecycle;
	const { localStore } = require("./local-store") as typeof LocalStore;
	const { protectionState } = require("./state") as typeof State;
	const queue = require("@/features/entry/queue") as typeof Queue;
	const { transportFor } = require("@/data/transport") as typeof Transport;
	const api = createAccountApi({
		baseUrl: BASE,
		meId: () => ME,
		protection: () => protectionState.load(SCOPE),
		fetch: server.fetch as typeof fetch,
	});
	const store = createSqliteStore();
	const outbox = createOutbox(store, SCOPE);
	const account = { baseUrl: BASE, userId: ME, api, outbox, store };
	let again = () => {};
	return {
		account,
		api,
		outbox,
		keySlot,
		protectionState,
		protectedAccount,
		localStore,
		slot: idOf(account),
		again: () => again(),
		/** What the session does at a start: who is signed in, and what the phone kept. */
		async signedIn() {
			await keySlot.keepOnly(idOf(account));
			await protectionState.load(SCOPE);
			await keySlot.load(idOf(account));
			return protectedAccount.attach(account, (next) => {
				again = next;
				return () => undefined;
			});
		},
		flush: () => queue.flushEntries(outbox, api, transportFor(api)),
	};
}
type App = ReturnType<typeof startApp>;

const until = async (done: () => boolean | Promise<boolean>) => {
	for (let i = 0; i < 1500; i++) {
		if (await done()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("it never came");
};
const isOpen = (app: App) => app.localStore.of(SCOPE) !== null;
const titles = async (app: App) =>
	(await app.api.expenses.list({ limit: 50, filter: "range=all" })).items.map(
		(e) => e.title,
	);

/** A whole row for the columns that matter here; the rest are empty. */
function wholeRow(table: RecordModel, given: object): WireRecord {
	const EMPTY: Record<string, unknown> = {
		Boolean: false,
		Int: 0,
		DateTime: "1970-01-01T00:00:00.000Z",
	};
	const row = Object.entries(recordSpec(table).columns).map(([name, type]) => [
		name,
		type.endsWith("?") ? null : (EMPTY[type] ?? ""),
	]);
	const known = new Set(row.map(([name]) => name));
	return {
		table,
		row: {
			...Object.fromEntries(row),
			...Object.fromEntries(
				Object.entries(given).filter(([name]) => known.has(name)),
			),
		},
	};
}

/** Fills the vault the way turning protection on does. */
async function sealLunch(server: Server, more: WireRecord[] = []) {
	const { getPrimitives } = require("@/crypto/native") as typeof Native;
	const { accountHost } = require("@retrospend/device-account");
	const { uploadAll } = require("@retrospend/device-sync");
	const { deviceServer } = require("./local-store") as typeof LocalStore;
	const app = startApp(server);
	const primitives = await getPrimitives();
	const keys = accountKeys();
	const row = wholeRow("Expense", {
		id: "4b0c1f0a-0000-4000-8000-000000000001",
		userId: ME,
		title: "Secret lunch",
		amount: "12.5",
		currency: "ARS",
		date: "2026-10-05T12:00:00.000Z",
		amountInUSD: "0",
		exchangeRate: "1500",
		pricingSource: "MANUAL",
		direction: "OUT",
		entryKind: "STANDARD",
		status: "FINALIZED",
		amortizeMode: "INSTALLMENTS",
	});
	const host = await accountHost(
		{
			userId: ME,
			api: app.api,
			timed: (run: (o: object) => unknown) => run({}),
			primitives,
			keys: () => ({
				accountKey: () => keys.accountKey,
				sealKey: () => keys.collectionKeys[0],
				findKey: () => keys.collectionKeys[0]?.key,
			}),
			bundle: deviceServer(),
			phoneZone: () => "UTC",
			now: Date.now,
			warn: () => undefined,
		},
		null,
	);
	await app.protectionState.learn(SCOPE, { protection: "OFF" });
	await uploadAll(host, [
		row,
		wholeRow("User", { ...user, monthlyIncomeCurrency: "USD" }),
		...more,
	]);
}

let dir: string;
let server: Server;
const open: (() => void)[] = [];
beforeEach(async () => {
	dir = tempDir();
	mockPhone = cipherFake(dir);
	mockKeystore.clear();
	server = await newServer();
	await sealLunch(server);
	mockKeystore.clear();
	server.requests.length = 0;
	server.bytes = "";
	mockHeavyLoads = 0;
	mockOpenFails = false;
	Object.assign(mockProof, { found: false, raised: true });
});
afterEach(async () => {
	for (const close of open.splice(0)) close();
	await new Promise((r) => setTimeout(r, 50));
	removeDir(dir);
});
async function attached(app: App) {
	const detach = await app.signedIn();
	open.push(detach);
	return detach;
}

it("P06: after an app restart the phone opens its records without asking again, also with no connection", async () => {
	const first = startApp(server);
	await first.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(first);
	expect(isOpen(first)).toBe(false);
	expect(first.protectedAccount.lifecycle.status().sync).toBe("locked");
	await first.keySlot.adopt(first.account, accountKeys());
	await until(() => isOpen(first));
	expect(await titles(first)).toEqual(["Secret lunch"]);

	// The app is killed: it closes nothing.
	server.online = false;
	const second = startApp(server);
	const from = Date.now();
	await attached(second);
	await until(() => isOpen(second));
	// It does not wait for a first pull it had before.
	expect(Date.now() - from).toBeLessThan(10_000);
	expect(await titles(second)).toEqual(["Secret lunch"]);
	expect(server.requests.filter((r) => r.includes("/keys"))).toEqual([]);
});

it("P54: a phone with unsent plain writes sends none of them in the clear once protection came on elsewhere", async () => {
	// Signed in and unprotected, it wrote offline.
	const before = startApp(server);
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
	const app = startApp(server);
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
		const { createSqliteStore } =
			require("@/data/sqlite-store") as typeof SqliteStore;
		const poll = () =>
			pollAccount(
				{ baseUrl: BASE, meId: ME },
				createSqliteStore(),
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
		const app = startApp(server);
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
		const app = startApp(server);
		await app.keySlot.keepOnly(app.slot);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		expect(await polled(app)).toEqual(["event:ev1"]);
	});
});

it("an account without protection loads none of it, also with keys on the phone", async () => {
	server.protection = "OFF";
	const app = startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "OFF" });
	await attached(app);
	await app.keySlot.adopt(app.account, accountKeys());
	app.again();
	await app.flush();
	expect(await app.protectedAccount.lifecycle.resumable()).toBeNull();
	await new Promise((r) => setTimeout(r, 50));
	expect(mockHeavyLoads).toBe(0);
	expect(isOpen(app)).toBe(false);
});

describe("what closes the store", () => {
	const opened = async () => {
		const app = startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		const detach = await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => isOpen(app));
		return { app, detach };
	};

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
		const app = startApp(server);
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
		const app = startApp(server);
		await app.keySlot.keepOnly(app.slot);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await app.keySlot.adopt(app.account, accountKeys());
		jest.spyOn(console, "warn").mockImplementation(() => undefined);
		mockOpenFails = true;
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
		const before = mockOpened;
		expect(await app.protectedAccount.inBackground(app.account, look)).toBe(
			true,
		);
		expect([mockOpened - before, isOpen(app)]).toEqual([0, true]);
		detach();
		await until(() => !isOpen(app));
		expect(await app.protectedAccount.inBackground(app.account, look)).toBe(
			true,
		);
		expect([mockOpened - before, isOpen(app)]).toEqual([1, false]);
		expect(seen).toEqual([true, true]);

		// The app runs in a JS context of its own, and writes while the task runs.
		const other = startApp(server);
		await attached(other);
		await until(() => isOpen(other));
		const task = startApp(server);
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
	const app = startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(app);
	await app.keySlot.adopt(app.account, accountKeys());
	await until(() => isOpen(app));
	server.online = false;
	const has = async () => (await app.account.store.keys(ACTIONS)).length;
	const at: Record<string, string> = {};
	for (const title of ["Secret one", "Secret two", "Secret three"]) {
		const before = new Set(await app.account.store.keys(ACTIONS));
		await app.api.expenses.create({
			title,
			amount: "1",
			currency: "ARS",
			date: "2026-10-06",
		});
		const [added] = (await app.account.store.keys(ACTIONS)).filter(
			(k) => !before.has(k),
		);
		at[title] = added as string;
	}
	expect(await has()).toBeGreaterThanOrEqual(3);

	// The app is killed, and a page of the file goes bad.
	const { DURABLE_FILE } = require("@/data/device-store");
	mockPhone.damage(DURABLE_FILE, at["Secret two"] as string);
	jest.spyOn(console, "warn").mockImplementation(() => undefined);
	const again = startApp(server);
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
		const app = startApp(server);
		await app.account.store.set(COPY, "Secret lunch");
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		return app;
	}

	it("go on a phone without the keys too", async () => {
		const app = await found();
		await attached(app);
		await until(async () => (await app.account.store.get(COPY)) === null);
	});

	it("are gone before the store answers anything", async () => {
		const app = await found();
		await app.keySlot.keepOnly(app.slot);
		await app.keySlot.adopt(app.account, accountKeys());
		let left: string | null = "not looked";
		const { store } = app.account;
		const remove = store.delete;
		store.delete = async (key) => {
			// Longer than an opening takes.
			if (key === COPY) await new Promise((done) => setTimeout(done, 5000));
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
	const app = startApp(server);
	const { actionsOf } = require("./open-account") as typeof OpenAccount;
	const store = {
		...app.account.store,
		get: async () => {
			throw new Error("database is locked");
		},
	};
	await expect(
		actionsOf({ ...app.account, store }).get("action:1"),
	).rejects.toThrow("locked");
});

describe("a turn-off that was sent and never answered", () => {
	const ROWS = `protectedRows:${SCOPE}:record:`;
	/** The app starts again with the marker such a turn-off leaves, and no connection. */
	async function unanswered() {
		const app = startApp(server);
		const { markerOf, durablePart } = require("@retrospend/device-account");
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => app.protectedAccount.lifecycle.status().sync === "ok");
		const marker = markerOf(durablePart(app.account.store, SCOPE));
		await marker.set({ flow: "off", sent: "k" });
		for (const close of open.splice(0)) close();
		await until(() => !isOpen(app));
		server.online = false;
		server.requests.length = 0;
		const again = startApp(server);
		await attached(again);
		await until(() => isOpen(again));
		return { app: again, marker };
	}
	const sync = (app: App) => app.protectedAccount.lifecycle.status().sync;
	const lunch = (app: App) =>
		app.api.expenses.create({
			title: "Secret tea",
			amount: "1",
			currency: "ARS",
			date: "2026-10-06",
		});
	const count = async (app: App, prefix: string) =>
		(await app.account.store.keys(prefix)).length;

	it("shows the rows and takes no write, and nothing leaves, until the server is asked and the head raised", async () => {
		const { app, marker } = await unanswered();
		expect(sync(app)).toBe("confirming");
		expect(await titles(app)).toEqual(["Secret lunch"]);
		const before = await count(app, ACTIONS);
		await expect(lunch(app)).rejects.toMatchObject({
			code: "protected_account",
		});
		expect(await count(app, ACTIONS)).toBe(before);
		expect(await app.protectedAccount.lifecycle.resumable()).toBeNull();

		// Nor through a decision about an issue.
		const { retry, discard } = app.protectedAccount.lifecycle;
		expect(await retry("i1")).toMatchObject({ ok: false, detail: "locked" });
		await expect(discard("i1")).rejects.toThrow("locked");

		// It says ON, but the commit may still be at work.
		mockProof.raised = false;
		server.online = true;
		app.again();
		await until(() => server.requests.includes("GET /me"));
		await new Promise((r) => setTimeout(r, 200));
		expect(sync(app)).toBe("confirming");
		expect(server.requests).not.toContain("POST /vault/writes");

		mockProof.raised = true;
		app.again();
		await until(() => sync(app) === "ok");
		expect(await marker.get()).toBeNull();
		await lunch(app);
		expect((await titles(app)).sort()).toEqual(["Secret lunch", "Secret tea"]);
	});

	it("gives the rows up once the server proves that it has them", async () => {
		const { app } = await unanswered();
		mockProof.found = true;
		server.protection = "OFF";
		server.online = true;
		app.again();
		await until(async () => (await count(app, ROWS)) === 0);
		await until(
			() => app.protectionState.peek(SCOPE) === "unprotected" && !isOpen(app),
		);
		expect(await count(app, "protected:")).toBe(0);
	});

	it("keeps every row, and takes writes again, when the server says OFF without a proof", async () => {
		const { app, marker } = await unanswered();
		const rows = await count(app, ROWS);
		server.protection = "OFF";
		server.online = true;
		app.again();
		await until(async () => (await marker.get()) === null && isOpen(app));
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(await count(app, ROWS)).toBe(rows);
		await lunch(app);
		expect(await count(app, ACTIONS)).toBeGreaterThan(0);
		expect((await titles(app)).sort()).toEqual(["Secret lunch", "Secret tea"]);
	});
});

describe("protection turned off on another phone", () => {
	it("the person's confirm alone sends and drops nothing: the server has to prove that it has the rows", async () => {
		const app = startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(app);
		await app.keySlot.adopt(app.account, accountKeys());
		await until(() => isOpen(app));
		const rows = `protectedRows:${SCOPE}:record:`;
		const before = await app.account.store.keys(rows);
		expect(before.length).toBeGreaterThan(0);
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
		} finally {
			global.fetch = real;
		}
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
		expect(await app.account.store.keys(rows)).toEqual(before);
	});
});

describe("the password's proof", () => {
	const PASSWORD = "Old passphrase 1";
	afterEach(() => {
		mockSwitch = null;
		jest.useRealTimers();
	});

	/** An unprotected account with keys, whose person just typed the password. */
	async function typed() {
		const { prepareEnable } = require("@retrospend/crypto/client");
		const { ARGON2_FLOOR } = require("@retrospend/crypto");
		server.protection = "OFF";
		const app = startApp(server);
		const { getPrimitives } = require("@/crypto/native") as typeof Native;
		const made = await prepareEnable(
			{ primitives: getPrimitives },
			{ userId: ME, password: PASSWORD },
			{ params: ARGON2_FLOOR },
		);
		const { body } = made;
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
		mockSwitch = async (_account, asked) => {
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

	it("is asked for again without one, and a sign-out stops the run that holds it", async () => {
		const { app, detach } = await typed();
		app.keySlot.takeProof(app.slot);
		expect(await turnOn(app)).toEqual({ ok: false, reason: "password" });

		let stopped = false;
		mockSwitch = async (_account, { signal }) => {
			detach();
			stopped = signal.aborted;
			return FAILED;
		};
		await turnOn(app);
		expect(stopped).toBe(true);
	});

	it("while a switch runs a background task ends at once, with nothing opened", async () => {
		const { app } = await typed();
		let ended: unknown;
		mockSwitch = async (account) => {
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
	const app = startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(app);
	const { durablePart, markerOf } = require("@retrospend/device-account");
	const { createSqliteStore } = require("@/data/sqlite-store");
	const marker = markerOf(durablePart(createSqliteStore(), SCOPE));
	const { resumable } = app.protectedAccount.lifecycle;
	expect(await resumable()).toBeNull();
	await marker.set({ flow: "off" });
	expect(await resumable()).toBe("off");
	await marker.set({ flow: "on", sent: "k" });
	expect(await resumable()).toBeNull();
	expect(await marker.get()).toBeNull();
});
