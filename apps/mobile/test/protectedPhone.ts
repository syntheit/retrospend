/// <reference types="node" />
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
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
import type * as Native from "@/crypto/native";
import type * as OutboxModule from "@/data/outbox";
import type * as SqliteStore from "@/data/sqlite-store";
import type * as Transport from "@/data/transport";
import type * as Queue from "@/features/entry/queue";
import type * as KeyHolder from "@/protection/key-holder";
import type * as Lifecycle from "@/protection/lifecycle";
import type * as LocalStore from "@/protection/local-store";
import type * as OpenAccount from "@/protection/open-account";
import type * as State from "@/protection/state";
import { memoryBackend } from "../../../packages/device-sync/test/memory-vault";
import { cipherFake } from "./cipherFake";
import { removeDir, tempDir } from "./nodeSqlite";

// The app's own path to a protected store, for real: the state's owner, the
// key holder, the client factory, the outbox, the encrypted files, the crypto,
// device-sync and the server's code in the bundle. The server is a vault in
// memory and a few plain answers, and it writes down every byte it gets. A
// new start of the app is a new set of modules over the same disk and keystore.
// Import this before anything of the app: the mocks are here.

export const BASE = "https://money.example.test";
export const BO = "user-bo";
export const ME = "cuser0000000000000000000a";
export const SCOPE = `${BASE}|${ME}`;
export const LUNCH_ID = "4b0c1f0a-0000-4000-8000-000000000001";
export const ACTIONS = `protected:${SCOPE}:action:`;

export let mockPhone: ReturnType<typeof cipherFake>;
export const mockKeystore = new Map<string, string>();
/** What the phone keeps out of its own backups (modules/this-phone). */
export const mockOutside = new Map<string, string>();
/** What the tests see and change of the part that opens stores. */
export const mockApp = {
	/** How often the module behind protection was loaded. */
	heavyLoads: 0,
	/** How many stores were opened. */
	opened: 0,
	/** The store's file cannot be opened. */
	openFails: false,
	/** The store opened last. */
	store: null as
		| Awaited<ReturnType<typeof OpenAccount.openAccount>>["store"]
		| null,
	/** Stands in for a whole turn-on when a test sets it. */
	switchOn: null as typeof OpenAccount.switchOn | null,
};

jest.mock("@/protection/open-account", () => {
	mockApp.heavyLoads++;
	const actual = jest.requireActual<typeof OpenAccount>(
		"@/protection/open-account",
	);
	return {
		...actual,
		openAccount: (...given: Parameters<typeof actual.openAccount>) => {
			mockApp.opened++;
			if (mockApp.openFails) return Promise.reject(new Error("no file"));
			return actual.openAccount(...given).then((open) => {
				mockApp.store = open.store;
				return open;
			});
		},
		switchOn: (...given: Parameters<typeof actual.switchOn>) =>
			(mockApp.switchOn ?? actual.switchOn)(...given),
	};
});
jest.mock("../modules/this-phone", () => ({
	ThisPhone: {
		get: async (name: string) => mockOutside.get(name) ?? null,
		set: async (name: string, text: string) => void mockOutside.set(name, text),
		clear: async () => mockOutside.clear(),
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
	listExpoFiles: () => mockPhone.deps.listFiles(),
}));
jest.mock("expo-file-system", () => require("./fileSystem"));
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
export const mockSession = { token: "token", meId: "" };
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

/** The clock of the machine, for a test that has to take as long as it says. */
export const inFullTime = global.setTimeout;
// Waits the app takes on purpose, a twentieth as long here, so that their order
// stays: a sign-out's for a step in flight (3 s), a first round's (5 s), and the
// pauses between the tries of an upload (0.5 to 4 s). A first pull (20 s) and
// every longer wait keep their length, and so does a test's own of 300 ms.
const SHORTENED = new Set([500, 1000, 2000, 3000, 4000, 5000]);
global.setTimeout = ((run: () => void, ms = 0, ...rest: []) =>
	inFullTime(
		run,
		SHORTENED.has(ms) ? ms / 20 : ms,
		...rest,
	)) as typeof setTimeout;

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
		/** Another one is another key set, or another password. */
		salt: KDF.salt,
		receipts: [] as Receipt[],
		/** The account's rows in the clear, as the server has them while protection is off. */
		rows: [] as WireRecord[],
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
		/** Every record of the vault, and a vault filled with them. */
		async records() {
			const all: Awaited<ReturnType<typeof vault.changes>>["records"] = [];
			let cursor: string | undefined;
			for (let more = true; more; ) {
				const page = await vault.changes({ cursor });
				all.push(...page.records);
				cursor = page.cursor;
				more = page.hasMore;
			}
			return all;
		},
		fill: restore,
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
						return { kdf: { ...KDF, salt: self.salt } };
					case "/me/protection/rows":
						return { rows: self.rows, nextCursor: null };
					case "/auth/prelogin":
						return { signIn: "argon2id", kdf: KDF };
					case "/vault/changes":
						return vault.changes({
							cursor: url.searchParams.get("cursor") ?? undefined,
						});
					case "/vault":
						if (self.protection === "ON")
							throw { status: 409, code: "conflict", reason: "wrong_state" };
						return vault.empty();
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
				const { status, code, reason } = error as {
					status: number;
					code: string;
					reason?: string;
				};
				return Response.json(
					{ type: "x", title: code, status, code, reason },
					{ status },
				);
			}
		},
	};
	return self;
}
type Server = Awaited<ReturnType<typeof newServer>>;

export const accountKeys = () => ({
	createdAt: "2026-12-24T10:00:00.000Z",
	publicKey: new Uint8Array(32).fill(1),
	accountKey: new Uint8Array(32).fill(2),
	collectionKeys: [
		{ keyId: new Uint8Array(16).fill(7), key: new Uint8Array(32).fill(9) },
	],
});

/** The app starts: nothing of an earlier run is in memory. */
export async function startApp(server: Server) {
	jest.resetModules();
	const { createAccountApi } =
		require("@/auth/account-api") as typeof AccountApi;
	const { createOutbox } = require("@/data/outbox") as typeof OutboxModule;
	const { phoneStore } = require("@/data/sqlite-store") as typeof SqliteStore;
	const { keySlot, idOf } =
		require("@/protection/key-holder") as typeof KeyHolder;
	const { protectedAccount } =
		require("@/protection/lifecycle") as typeof Lifecycle;
	const { localStore } =
		require("@/protection/local-store") as typeof LocalStore;
	const { protectionState } = require("@/protection/state") as typeof State;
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
export type App = Awaited<ReturnType<typeof startApp>>;

export const until = async (done: () => boolean | Promise<boolean>) => {
	for (let i = 0; i < 1500; i++) {
		if (await done()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("it never came");
};
export const isOpen = (app: App) => app.localStore.of(SCOPE) !== null;
export const titles = async (app: App) =>
	(await app.api.expenses.list({ limit: 50, filter: "range=all" })).items.map(
		(e) => e.title,
	);

/** A whole row for the columns that matter here; the rest are empty. */
export function wholeRow(table: RecordModel, given: object): WireRecord {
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

/** What the vault was filled with last. */
export let plainRows: WireRecord[] = [];
/** Fills the vault the way turning protection on does. */
export async function sealLunch(server: Server, more: WireRecord[] = []) {
	const { getPrimitives } = require("@/crypto/native") as typeof Native;
	const { accountHost } = require("@retrospend/device-account");
	const { uploadAll } = require("@retrospend/device-sync");
	const { deviceServer } =
		require("@/protection/local-store") as typeof LocalStore;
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
	plainRows = [
		row,
		wholeRow("User", { ...user, monthlyIncomeCurrency: "USD" }),
		...more,
	];
	await uploadAll({ ...host, vault: server.vault }, plainRows);
}

/** The receipt of a phone that turned protection off, and knew what this one knows or, `incomplete`, nothing of it. `purpose`: what that phone said of it. */
export async function receiptOf(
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

/** What sealLunch leaves on the server, on the disk and in the keystore. */
let sealed: {
	records: Awaited<ReturnType<Server["records"]>>;
	disk: [name: string, bytes: Buffer][];
	keys: [string, string][];
	secrets: [string, string][];
} | null = null;

/** sealLunch once per file; every later test gets a copy of what it left. */
async function sealedLunch(server: Server) {
	if (!sealed) {
		await sealLunch(server);
		sealed = {
			records: await server.records(),
			disk: readdirSync(dir).map((f) => [f, readFileSync(join(dir, f))]),
			keys: [...mockPhone.files],
			secrets: [...mockPhone.secrets.values],
		};
		return;
	}
	await server.fill(sealed.records);
	for (const [name, bytes] of sealed.disk)
		writeFileSync(join(dir, name), bytes);
	for (const [name, key] of sealed.keys) mockPhone.files.set(name, key);
	for (const [name, value] of sealed.secrets)
		mockPhone.secrets.values.set(name, value);
}

export let dir: string;
export let server: Server;
/** The phone meets a server that has nothing of it. */
export async function otherServer() {
	server = await newServer();
}

const open: (() => void)[] = [];
/** The app lets go of every account it was attached to, as when it is closed. */
export function detachAll() {
	for (const close of open.splice(0)) close();
}
/** Every start of the app in this test that was attached. */
const started: App["protectedAccount"][] = [];

/** Each test of the file starts with a phone that has turned protection on and holds one sealed expense. */
export function everyTestOnASealedPhone() {
	beforeEach(async () => {
		dir = tempDir();
		mockPhone = cipherFake(dir);
		mockKeystore.clear();
		mockOutside.clear();
		Object.assign(mockSession, { token: "token", meId: ME });
		await otherServer();
		await sealedLunch(server);
		mockKeystore.clear();
		server.requests.length = 0;
		server.bytes = "";
		mockApp.heavyLoads = 0;
		mockApp.openFails = false;
	});
	afterEach(async () => {
		detachAll();
		// A store still closing would log, or load a module, after the test is over.
		await Promise.all(started.splice(0).map((app) => app.letGo()));
		await new Promise((r) => setTimeout(r, 50));
		removeDir(dir);
	});
}
export async function attached(app: App) {
	started.push(app.protectedAccount);
	const detach = await app.signedIn();
	open.push(detach);
	return detach;
}
