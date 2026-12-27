import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type RecordModel,
	recordSpec,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import type { VaultWritesDto } from "@retrospend/api-contract/vault";
import type * as Crypto from "@retrospend/crypto";
import type { Receipt } from "@retrospend/device-sync/types";
import type * as AccountApi from "@/auth/account-api";
import type * as ProvePassword from "@/auth/prove-password";
import type * as Native from "@/crypto/native";
import type { ReadCache } from "@/data/cache";
import type * as OutboxModule from "@/data/outbox";
import type * as SqliteStore from "@/data/sqlite-store";
import type * as Transport from "@/data/transport";
import type * as Catalog from "@/features/entry/catalog";
import type * as Queue from "@/features/entry/queue";
import type * as Home from "@/features/home/source";
import type * as LoadCached from "@/features/read/loadCached";
import type * as ReadReader from "@/features/read/reader";
import type * as PollAccount from "@/push/pollAccount";
import { memoryBackend } from "../../../../packages/device-sync/test/memory-vault";
import { cipherFake } from "../../test/cipherFake";
import { disk } from "../../test/fileSystem";
import { removeDir, tempDir } from "../../test/nodeSqlite";
import { fileOf } from "../../test/storeDisk";
import type * as EndProtection from "./endProtection";
import type * as KeyHolder from "./key-holder";
import type * as Lifecycle from "./lifecycle";
import type * as LocalStore from "./local-store";
import type * as MadeKeys from "./made-keys";
import type * as OpenAccount from "./open-account";
import type * as State from "./state";

// The app's own path to a protected store, for real: the state's owner, the
// key holder, the client factory, the outbox, the encrypted files, the crypto,
// device-sync and the server's code in the bundle. The server is a vault in
// memory and a few plain answers, and it writes down every byte it gets. A
// new start of the app is a new set of modules over the same disk and keystore.

const BASE = "https://money.example.test";
const BO = "user-bo";
const ME = "cuser0000000000000000000a";
const SCOPE = `${BASE}|${ME}`;
const LUNCH_ID = "4b0c1f0a-0000-4000-8000-000000000001";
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
	listExpoFiles: () => mockPhone.deps.listFiles(),
}));
jest.mock("expo-file-system", () => require("../../test/fileSystem"));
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
/** Who is signed in, as the session has it: the token first, then the account. */
const mockSession = { token: "token", meId: "" };
jest.mock("@/auth/token-store", () => ({
	createTokenStore: () => ({ get: async () => mockSession.token }),
	tokenTag: () => "tag",
}));
jest.mock("@/push/apns", () => ({
	apns: {
		supported: false,
		schedule: async () => undefined,
		dismissShown: async () => undefined,
	},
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

const KDF = { salt: "oKGio6SlpqeoqaqrrK2urw", memoryKiB: 65536, passes: 3 };

/** The server: what it answers, and every byte it was sent. */
async function newServer() {
	const { vault, restore, damage } = await memoryBackend();
	const self = {
		protection: "ON" as "ON" | "OFF",
		online: true,
		/** Until a password reset deletes the key set. */
		hasKeys: true,
		receipts: [] as Receipt[],
		events: [] as object[],
		requests: [] as string[],
		/** Answers of routes that need no more than one. */
		plain: {} as Record<string, object>,
		/** Runs before a request is answered. */
		before: async (_path: string) => {},
		/** Runs once it is done and not answered yet: a throw loses the answer. */
		after: async (_path: string) => {},
		bytes: "",
		vault,
		/** Nobody can open the record any more. */
		damage,
		/** The commit of a turn-off deletes it. */
		dropVault: () => restore([]),
		/** The vault as it is now; the answer puts it back, as a restored server has it. */
		async backup() {
			const { records } = await vault.changes({});
			return () => restore(records);
		},
		async fetch(input: RequestInfo | URL, init?: RequestInit) {
			if (!self.online) throw new TypeError("Network request failed");
			const request = new Request(input, init);
			const url = new URL(request.url);
			const path = url.pathname.replace("/api/v1", "");
			const body = await request.text();
			const isBo = request.headers.get("authorization") === "Bearer bo";
			self.requests.push(`${isBo ? "Bo: " : ""}${request.method} ${path}`);
			self.bytes += request.url + body;
			await self.before(path);
			const answer = async () => {
				switch (path) {
					case "/me/protection":
						return { state: self.protection, receipts: self.receipts };
					case "/me":
						return isBo
							? { id: BO, protection: "OFF" }
							: {
									id: ME,
									email: "ana@example.com",
									protection: self.protection,
								};
					case "/me/protection/keys":
						if (!self.hasKeys) throw { status: 404, code: "not_found" };
						return {};
					case "/me/protection/rows":
						return { rows: [], nextCursor: null };
					case "/auth/prelogin":
						return { signIn: "argon2id", kdf: KDF };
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
						return self.plain[path + url.search] ?? self.plain[path] ?? {};
				}
			};
			try {
				const answered = await answer();
				await self.after(path);
				return Response.json(answered, {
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
async function startApp(server: Server) {
	jest.resetModules();
	const { createAccountApi } =
		require("@/auth/account-api") as typeof AccountApi;
	const { createOutbox } = require("@/data/outbox") as typeof OutboxModule;
	const { phoneStore } = require("@/data/sqlite-store") as typeof SqliteStore;
	const { keySlot, idOf } = require("./key-holder") as typeof KeyHolder;
	const { protectedAccount } = require("./lifecycle") as typeof Lifecycle;
	const { localStore } = require("./local-store") as typeof LocalStore;
	const { protectionState } = require("./state") as typeof State;
	const queue = require("@/features/entry/queue") as typeof Queue;
	const { transportFor } = require("@/data/transport") as typeof Transport;
	const api = createAccountApi({
		baseUrl: BASE,
		meId: () => mockSession.meId,
		protection: () => protectionState.load(SCOPE),
		fetch: server.fetch as typeof fetch,
	});
	const store = await phoneStore.createAccount(SCOPE);
	const outbox = createOutbox(store.durable, SCOPE);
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
type App = Awaited<ReturnType<typeof startApp>>;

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
	const app = await startApp(server);
	const primitives = await getPrimitives();
	const keys = accountKeys();
	const row = wholeRow("Expense", {
		id: LUNCH_ID,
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
			now: Date.now,
			defaultName: () => "Everything else",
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

/** The receipt of a phone that turned protection off, and knew what this one knows or, `incomplete`, nothing of it. `purpose`: what that phone said of it. */
async function receiptOf(
	app: App,
	incomplete = false,
	purpose?: Crypto.ReceiptPurpose,
	/** Uploads of this phone it knew of that this phone had no answer for. */
	more = 0,
): Promise<Receipt> {
	const { receiptTag, sealKnownUploads, fromBase64Url } =
		require("@retrospend/crypto") as typeof Crypto;
	const { getPrimitives } = require("@/crypto/native") as typeof Native;
	const p = await getPrimitives();
	const {
		highest: head,
		period,
		knows: known,
		writer,
	} = JSON.parse(
		(await app.account.store.durable.get(`protected:${SCOPE}:vault`)) as string,
	);
	const secret = fromBase64Url(period) as Uint8Array;
	const all = { ...known, [writer]: (known[writer] ?? 0) + more };
	const knows = sealKnownUploads(
		p,
		secret,
		ME,
		incomplete ? {} : more > 0 ? all : known,
	);
	const tag = receiptTag(p, secret, ME, { head, knows }, purpose);
	return { head, knows, tag };
}

let dir: string;
let server: Server;
const open: (() => void)[] = [];
beforeEach(async () => {
	dir = tempDir();
	mockPhone = cipherFake(dir);
	mockKeystore.clear();
	Object.assign(mockSession, { token: "token", meId: ME });
	server = await newServer();
	await sealLunch(server);
	mockKeystore.clear();
	server.requests.length = 0;
	server.bytes = "";
	mockHeavyLoads = 0;
	mockOpenFails = false;
});
afterEach(async () => {
	for (const close of open.splice(0)) close();
	// A store still closing would log, or load a module, after the test is over.
	await Promise.all(started.splice(0).map((app) => app.letGo()));
	await new Promise((r) => setTimeout(r, 50));
	removeDir(dir);
});
/** Every start of the app in this test that was attached. */
const started: App["protectedAccount"][] = [];
async function attached(app: App) {
	started.push(app.protectedAccount);
	const detach = await app.signedIn();
	open.push(detach);
	return detach;
}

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
	expect(mockHeavyLoads).toBe(0);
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
		for (const close of open.splice(0)) close();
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
		server = await newServer();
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

describe("protection turned off on another phone", () => {
	const ROWS = `protectedRows:${SCOPE}:record:`;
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
	const posts = () => server.requests.filter((r) => r === "POST /expenses");

	it("P47: until the person decides nothing changes: it reads, takes writes and counts them, also after a restart", async () => {
		const app = await ended();
		expect(waiting(app)).toEqual({ unsent: 0, way: "confirm" });
		const rows = await rowsOf(app);
		await book(app);
		await until(() => waiting(app)?.unsent === 1);
		expect((await titles(app)).sort()).toEqual(["Secret lunch", "Secret tea"]);
		for (const close of open.splice(0)) close();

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
		const { before } = server;
		server.before = async (path) => {
			await before(path);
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
		for (const close of open.splice(0)) close();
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
		for (const close of open.splice(0)) close();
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
		for (const close of open.splice(0)) close();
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
		for (const close of open.splice(0)) close();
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

	it("this phone turns it off itself: a change it could not upload any more goes to the server before its copy goes", async () => {
		const first = await startApp(server);
		await first.protectionState.learn(SCOPE, { protection: "ON" });
		await attached(first);
		await first.keySlot.adopt(first.account, accountKeys());
		await until(() => first.protectedAccount.lifecycle.status().sync === "ok");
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
		for (const close of open.splice(0)) close();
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
		// What the screens and the export say of the rows.
		expect(await lifecycle.isPartial()).toBe(true);
		const keptNow = () => app.account.store.cache.keys(`cache:${SCOPE}:kept.`);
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
	});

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
		for (const close of open.splice(0)) close();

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
		expect(await ending().endProtectionHere(app.account, "typed")).toBe(false);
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
		for (const close of open.splice(0)) close();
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
				app.account.store.cache.commit([[`${ROWS}r1`, '{"p":null}']]),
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
			expect(await ending().endProtectionHere(app.account, "typed")).toBe(
				false,
			);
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
		expect(await ending().endProtectionHere(app.account, "typed")).toBe(false);
		expect(app.protectionState.peek(SCOPE)).toBe("protected");
	});

	it("nor without the password, or when its store cannot be read", async () => {
		const app = await signedInAnew(await ended());
		await app.protectedAccount.letGo();
		expect(await ending().endProtectionHere(app.account, null)).toBe(false);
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
		const app = await startApp(server);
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

	it("P36: turning on does not start for an account whose keys were never saved: nothing is read or sent", async () => {
		server.protection = "OFF";
		let app = await startApp(server);
		await app.protectionState.learn(SCOPE, { protection: "OFF" });
		await attached(app);
		server.requests.length = 0;
		// No key set, so no password can be proved either.
		expect(await turnOn(app)).toEqual({ ok: false, reason: "password" });
		// A key that is made and shown, and never confirmed, is none.
		const { prepareEnable } = require("@retrospend/crypto/client");
		const { ARGON2_FLOOR } = require("@retrospend/crypto");
		const { getPrimitives } = require("@/crypto/native") as typeof Native;
		await prepareEnable(
			{ primitives: getPrimitives },
			{ userId: ME, password: PASSWORD },
			{ params: ARGON2_FLOOR },
		);
		expect(await turnOn(app)).toEqual({ ok: false, reason: "password" });
		app = await startApp(server);
		await attached(app);
		expect(app.keySlot.current(app.slot)).toBeNull();
		expect(await turnOn(app)).toEqual({ ok: false, reason: "password" });
		jest.spyOn(app.keySlot, "takeProof").mockReturnValue("typed");
		expect(await turnOn(app)).toMatchObject({ ok: false, detail: "locked" });
		expect(server.requests.filter((r) => r !== "GET /me")).toEqual([]);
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

	it("how it ended is there before the store opens again, and the app stays on the screen all the while", async () => {
		const { app } = await typed();
		mockSwitch = async () => ({ ok: true });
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
	const app = await startApp(server);
	await app.protectionState.learn(SCOPE, { protection: "ON" });
	await attached(app);
	const { durablePart, markerOf } = require("@retrospend/device-account");
	const marker = markerOf(durablePart(app.account.store.durable, SCOPE));
	const { resumable } = app.protectedAccount.lifecycle;
	expect(await resumable()).toBeNull();
	await marker.set({ flow: "off" });
	expect(await resumable()).toBe("off");
	await marker.set({ flow: "on", sent: "k" });
	expect(await resumable()).toBeNull();
	expect(await marker.get()).toBeNull();
});

describe("turning on with keys that somebody else may have made", () => {
	/** An account that is not protected, with this phone's record of the set it made. */
	async function ready(made: (keys: ReturnType<typeof accountKeys>) => object) {
		server = await newServer();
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
		expect(await turnOn(app)).toEqual({ ok: false, reason: "foreign_keys" });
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
		expect(await turnOn(app)).toEqual({ ok: false, reason: "foreign_keys" });
		expect(uploads()).toBe(0);
	});

	it("seals nothing with keys that come in between two uploads", async () => {
		const app = await ready(() => ({}));
		server.before = async (path) => {
			if (path === "/vault/changes")
				await app.keySlot.adopt(app.account, {
					...accountKeys(),
					createdAt: "2026-12-25T10:00:00.000Z",
					publicKey: new Uint8Array(32).fill(5),
				});
		};
		expect((await turnOn(app)).ok).toBe(false);
		expect(uploads()).toBe(0);
	});
});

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
				ended: await settled(endProtectionHere(app.account, null)),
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
		for (const close of open.splice(0)) close();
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
