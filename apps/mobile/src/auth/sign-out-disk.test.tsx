import { existsSync } from "node:fs";
import { join } from "node:path";
import { IntlProvider } from "use-intl";
import {
	CACHE_FILE,
	createDeviceStore,
	type DeviceStore,
	DURABLE_FILE,
	PLAIN_FILE,
} from "@/data/device-store";
import type { SqlDriver } from "@/data/engine-db/driver";
import { engineScope } from "@/data/engine-db/names";
import { closeQuietly } from "@/data/engine-db/open";
import { bookedRow, booking, create } from "@/data/outboxFixtures";
import { accountScope } from "@/data/scope";
import { FIRST_RUN_KEY } from "@/data/store";
import { loadMessages } from "@/lib/i18n";
import { type CipherFake, cipherFake } from "../../test/cipherFake";
import type { Tree } from "../../test/harness";
import { nodeDriver, removeDir, tempDir } from "../../test/nodeSqlite";
import type { Discard } from "./leaving";
import { StoreNotOpen } from "./StoreNotOpen";
import {
	ServerConnectionProvider,
	useServerConnection,
} from "./server-connection";
import { SessionProvider, useSession } from "./session";
import { tokenKey } from "./token-store";

const { act: actOf, create: createOf } = require("react-test-renderer");

// Signing out from the screen that shows while the phone's store cannot be
// opened: the real session, the real store on a fake disk, the real question.
// Whatever state the store is in when the person says yes, nothing of the
// account stays, or the app says so and the next start finishes it.

const BASE = "https://srv.example";
const ME = { id: "u1", name: "Ana" };
const MINE = accountScope(BASE, ME.id);
const OTHER = accountScope(BASE, "u2");
const unsent = `outbox:${MINE}:0000000001:mine`;
const mine = [`acked:${MINE}:0000000002:sent`, unsent];
const theirs = [
	`acked:${OTHER}:0000000002:theirs`,
	`outbox:${OTHER}:0000000001:theirs`,
];
const KEYS_ITEM = "retrospend.protection.keys";
const SERVER_ITEM = "retrospend.serverUrl";

const mockPhone = {} as { current: CipherFake };
const mockDevice = {} as { current: DeviceStore };
jest.mock("@/data/sqlite-store", () => {
	const device = () => mockDevice.current;
	return {
		createSqliteStore: () => ({
			get: (k: string) => device().store.get(k),
			set: (k: string, v: string) => device().store.set(k, v),
			delete: (k: string) => device().store.delete(k),
			keys: (p: string) => device().store.keys(p),
			commit: (e: [string, string | null][]) => device().store.commit(e),
		}),
		screenChoices: { clear: () => device().choices.clear() },
		forgetPlainStore: () => device().forgetPlain(),
		wipeStore: () => device().wipe(),
	};
});
jest.mock("@/lib/secure-store", () => {
	const secrets = () => mockPhone.current.secrets;
	const alive = async () => mockStep();
	return {
		secureStore: {
			getItemAsync: (k: string) => alive().then(() => secrets().get(k)),
			setItemAsync: (k: string, v: string) =>
				alive().then(() => secrets().set(k, v)),
			deleteItemAsync: (k: string) => alive().then(() => secrets().delete(k)),
		},
	};
});
const mockStep = () => step();
let mockMe: () => Promise<unknown>;
jest.mock("@retrospend/api-client", () => ({
	createRetrospendClient: () => ({
		platform: { me: () => mockMe() },
		protection: {
			keys: async () => ({ createdAt: "2026-12-24T10:00:00.000Z" }),
			openKeys: async () => ({}),
		},
	}),
}));
jest.mock("@/crypto/native", () => ({ getPrimitives: async () => ({}) }));
jest.mock("@retrospend/api-contract", () => ({}));
jest.mock("expo-crypto", () => ({ randomUUID: () => "key-1" }));
jest.mock("./auth-api", () => ({
	createAuthApi: () => ({
		clearLocal: async () => undefined,
		signOut: () => mockSignOut(),
		signIn: async () => {
			await mockPhone.current.secrets.set(mockToken(), "t2");
			return { status: "signedIn" };
		},
		takeUnlock: () => null,
	}),
}));
let mockSignOut: () => Promise<void>;
const mockToken = () => tokenKey(BASE);
const mockRecord = jest.fn(async (_kind: string, _error: unknown) => {});
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({
		clear: async () => undefined,
		record: (kind: string, error: unknown) => mockRecord(kind, error),
	}),
}));
jest.mock("@/features/settings/security/exportFiles", () => ({
	sweepExports: () => undefined,
}));
jest.mock("@/push/control", () => ({
	createPushControl: () => null,
	forgetServerPush: async () => undefined,
}));
jest.mock("@/data/engine-db/sweep", () => ({
	sweepEngineDbs: async () => undefined,
}));
type Button = { style?: string; onPress?: () => unknown };
const mockAlert = jest.fn(
	(_title: string, _text?: string, _b?: Button[]) => {},
);
jest.mock("@/ui/alert", () => ({
	showAlert: (title: string, text?: string, buttons?: Button[]) =>
		mockAlert(title, text, buttons),
}));

let dir: string;
let phone: CipherFake;
/** What the disk does with a file: it opens unless a test says otherwise. */
let refuse: { open?: string; remove?: boolean; full?: boolean | string };
/** Counts what the app asks of the disk and the keystore; from `at` on, the process is dead. */
let death: { at: number; steps: number };
let drivers: SqlDriver[] = [];
const step = () => {
	death.steps += 1;
	if (death.steps >= death.at) throw new Error("died");
};
let live: ReturnType<typeof useSession>;
let server: ReturnType<typeof useServerConnection>;
let tree: Tree | null = null;
let processes = 0;

function App() {
	live = useSession();
	server = useServerConnection();
	return live.state.status === "notReady" ? (
		<StoreNotOpen onRetry={live.retryStore} />
	) : null;
}
const wait = (ms: number) =>
	actOf(async () => {
		await jest.advanceTimersByTimeAsync(ms);
	});

/** The app starts, over whatever the disk and the keystore hold. */
async function launch() {
	await actOf(async () => tree?.unmount());
	// What a process that ended had open is closed, and rolled back.
	for (const driver of drivers) closeQuietly(driver);
	drivers = [];
	death = { at: Number.POSITIVE_INFINITY, steps: 0 };
	processes += 1;
	const { openFile, deleteFile, secrets } = phone.deps;
	const write = (name: string, sql: string) => {
		step();
		if (
			(refuse.full === true || refuse.full === name) &&
			/^(INSERT|DELETE)/.test(sql)
		)
			throw Object.assign(new Error("disk is full"), { errcode: 13 });
	};
	mockDevice.current = createDeviceStore(
		{
			...phone.deps,
			secrets: {
				get: async (name) => {
					step();
					return secrets.get(name);
				},
				set: async (name, value) => {
					step();
					await secrets.set(name, value);
				},
				delete: async (name) => {
					step();
					await secrets.delete(name);
				},
			},
			openFile: (name) => {
				step();
				if (name === refuse.open)
					throw Object.assign(new Error("unable to open"), { errcode: 14 });
				const driver = openFile(name);
				drivers.push(driver);
				return {
					...driver,
					exec: (sql) => {
						write(name, sql);
						driver.exec(sql);
					},
					run: (sql, params) => {
						write(name, sql);
						driver.run(sql, params);
					},
					runAsync: async (sql, params) => {
						write(name, sql);
						await driver.runAsync(sql, params);
					},
				};
			},
			deleteFile: (name) => {
				death.steps += 1;
				return death.steps < death.at && !refuse.remove && deleteFile(name);
			},
		},
		{ allowPlain: false, process: processes, report: () => undefined },
	);
	await actOf(async () => {
		tree = createOf(
			<ServerConnectionProvider>
				<SessionProvider>
					<IntlProvider locale="en" messages={loadMessages("en")}>
						<App />
					</IntlProvider>
				</SessionProvider>
			</ServerConnectionProvider>,
		);
	});
	await wait(100);
}

/** The keys in a file, read past its cipher, whatever the app can still open. */
function onDisk(name: string): string[] {
	if (!existsSync(join(dir, name))) return [];
	const file = nodeDriver(join(dir, name));
	const has = file.all("SELECT 1 FROM sqlite_master WHERE name = 'storage'");
	const rows = has.length
		? file.all<{ key: string }>("SELECT key FROM storage ORDER BY key")
		: [];
	file.close();
	return rows.map((r) => r.key);
}
const queued = () =>
	onDisk(DURABLE_FILE).filter((k) => /^(outbox|acked):/.test(k));
const cached = () => onDisk(CACHE_FILE).filter((k) => k.startsWith("cache:"));
const secrets = () => phone.secrets.values;

/** An account in use: unsent changes, reads, keys and a token. Another one left unsent changes here. */
async function signedIn() {
	secrets().set(SERVER_ITEM, BASE);
	secrets().set(tokenKey(BASE), "t");
	// Not a reinstall: this phone has run before.
	await createDeviceStore(phone.deps, {
		allowPlain: false,
		process: 0,
		report: () => undefined,
	}).store.set(FIRST_RUN_KEY, "2026-10-01");
	await launch();
	expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	await live.local?.outbox.enqueue(create("mine"));
	await live.local?.outbox.enqueue(
		create("sent", booking("sent", null, bookedRow("sent"))),
	);
	await live.local?.outbox.markSent("sent", { version: "v" });
	await live.local?.cache.write("home", 1, { spent: 1 });
	for (const key of theirs) await mockDevice.current.store.set(key, "{}");
	secrets().set(
		KEYS_ITEM,
		JSON.stringify({
			v: 1,
			change: null,
			publicKey: "A".repeat(43),
			account: engineScope(BASE, ME.id),
			createdAt: "2026-12-24T10:00:00.000Z",
			accountKey: "A".repeat(43),
			collectionKeys: [["00112233445566778899aabbccddeeff", "A".repeat(43)]],
		}),
	);
	expect(queued()).toEqual([...mine, ...theirs].sort());
	expect(cached().length).toBeGreaterThan(1);
}

const press = async () => {
	const button = tree?.root
		.findAll(
			(n) =>
				n.props.accessibilityRole === "button" &&
				typeof n.props.onPress === "function",
		)
		.at(-1);
	mockAlert.mockClear();
	const onPress = button?.props.onPress as (() => void) | undefined;
	await actOf(async () => onPress?.());
	const [, text, buttons] = mockAlert.mock.calls[0] ?? [];
	expect(text).toBe(
		"Unsent changes of every account on this phone are deleted.",
	);
	mockAlert.mockClear();
	return buttons ?? [];
};
const confirm = (buttons: Button[]) =>
	actOf(async () => {
		await buttons.find((b) => b.style === "destructive")?.onPress?.();
	});

/** Nothing of the account is left, and nothing comes back later or at the next start. */
async function expectGone(kept: string[] = []) {
	await wait(5000);
	expect(live.state).toEqual({ status: "signedOut", expired: false });
	const look = () => ({
		queue: queued(),
		cache: cached(),
		token: secrets().has(tokenKey(BASE)),
		keys: secrets().has(KEYS_ITEM),
	});
	const nothing = {
		queue: [...kept].sort(),
		cache: [],
		token: false,
		keys: false,
	};
	expect(look()).toEqual(nothing);
	await launch();
	expect(live.state).toEqual({ status: "signedOut", expired: false });
	expect(look()).toEqual(nothing);
	// It was no reinstall: the server is still the saved one.
	expect(live.baseUrl).toBe(BASE);
}

beforeEach(() => {
	jest.useFakeTimers();
	jest.spyOn(console, "warn").mockImplementation(() => {});
	dir = tempDir();
	phone = cipherFake(dir);
	mockPhone.current = phone;
	refuse = {};
	death = { at: Number.POSITIVE_INFINITY, steps: 0 };
	mockMe = async () => ME;
	mockSignOut = async () => undefined;
	mockAlert.mockClear();
	mockRecord.mockClear();
});
afterEach(async () => {
	await actOf(async () => tree?.unmount());
	tree = null;
	for (const driver of drivers) closeQuietly(driver);
	drivers = [];
	jest.useRealTimers();
	jest.restoreAllMocks();
	removeDir(dir);
});

it("a store that never opens again: both files and their keys go, and sign-in stays on the screen", async () => {
	await signedIn();
	const old = [phone.files.get(DURABLE_FILE), phone.files.get(CACHE_FILE)];
	phone.files.set(DURABLE_FILE, "someone else's key");
	await launch();
	expect(live.state.status).toBe("notReady");
	await confirm(await press());
	for (const key of old) expect([...secrets().values()]).not.toContain(key);
	expect(mockAlert).not.toHaveBeenCalled();
	await expectGone();
});

it("a store that opens while the question is up: this account's changes and reads go, another's stay", async () => {
	await signedIn();
	refuse.open = DURABLE_FILE;
	await launch();
	expect(live.state.status).toBe("notReady");
	const buttons = await press();
	refuse = {};
	await wait(1500);
	expect(live.state.status).toBe("signedIn");
	await confirm(buttons);
	expect(mockAlert).not.toHaveBeenCalled();
	await expectGone(theirs);
});

it("a store that opens before the next try: the same", async () => {
	await signedIn();
	refuse.open = DURABLE_FILE;
	await launch();
	const buttons = await press();
	refuse = {};
	expect(live.state.status).toBe("notReady");
	await confirm(buttons);
	await expectGone(theirs);
});

it("a store that opens but no longer says whose it is: everything goes", async () => {
	await signedIn();
	refuse.open = DURABLE_FILE;
	await launch();
	const buttons = await press();
	refuse = {};
	phone.deps.deleteFile(CACHE_FILE);
	await confirm(buttons);
	await expectGone();
});

it("a store that cannot be opened now: the person said yes, so both files go", async () => {
	await signedIn();
	refuse.open = DURABLE_FILE;
	await launch();
	await confirm(await press());
	// The disk still refuses: the app does not say it is done.
	expect(mockAlert).toHaveBeenCalledTimes(1);
	// Nor does it ask for the store again.
	await wait(5000);
	expect(live.state).toEqual({ status: "signedOut", expired: false });
	refuse = {};
	await launch();
	await expectGone();
});

it("the same without a yes: nothing is touched, and the app opens once the store does", async () => {
	await signedIn();
	const before = [queued(), cached()];
	refuse.open = DURABLE_FILE;
	await launch();
	await press();
	await wait(3000);
	expect([queued(), cached()]).toEqual(before);
	refuse = {};
	await wait(1000);
	expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	expect([queued(), cached()]).toEqual(before);
	expect(secrets().has(KEYS_ITEM)).toBe(true);
});

it("a keystore that deletes nothing now: it says so, and the next start ends the session before anything opens", async () => {
	await signedIn();
	refuse.open = DURABLE_FILE;
	await launch();
	phone.secrets.failing.delete = true;
	await confirm(await press());
	expect(mockAlert).toHaveBeenCalledTimes(1);
	expect(mockAlert.mock.calls[0]?.[1]).toBe(
		"Some of your data is still on this phone.",
	);
	expect(live.state).toEqual({ status: "signedOut", expired: false });
	phone.secrets.failing.delete = false;
	refuse = {};
	await launch();
	await expectGone();
});

it("files that cannot be deleted now are said, and gone at the next start", async () => {
	await signedIn();
	phone.files.set(DURABLE_FILE, "someone else's key");
	await launch();
	refuse.remove = true;
	await confirm(await press());
	expect(mockAlert).toHaveBeenCalledTimes(1);
	refuse = {};
	await launch();
	await expectGone();
});

it("a sign-in after a sign-out that was not finished is not ended by the next start", async () => {
	await signedIn();
	refuse.open = DURABLE_FILE;
	await launch();
	await confirm(await press());
	refuse = {};
	await actOf(async () => {
		await live.signIn("ana@example.com", "typed");
	});
	expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	expect(queued()).toEqual([]);
	await live.local?.outbox.enqueue(create("new"));
	await launch();
	expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	expect(queued()).toHaveLength(1);
});

it("a profile that arrives after the sign-out is not written back", async () => {
	await signedIn();
	let answer: (me: unknown) => void = () => {};
	mockMe = () => new Promise((resolve) => (answer = resolve));
	await launch();
	expect(live.state.status).toBe("signedIn");
	await actOf(async () => live.signOut({ discardUnsynced: "mine" }));
	await actOf(async () => answer(ME));
	await expectGone(theirs);
});

it("the plain file an earlier build kept is not copied back", async () => {
	await signedIn();
	const plain = nodeDriver(join(dir, PLAIN_FILE));
	plain.exec(
		"CREATE TABLE storage (key TEXT PRIMARY KEY NOT NULL, value TEXT)",
	);
	plain.run("INSERT INTO storage VALUES (?, '{}')", [
		`outbox:${MINE}:0000000001:old`,
	]);
	plain.close();
	phone.files.set(DURABLE_FILE, "someone else's key");
	await launch();
	await confirm(await press());
	await expectGone();
	expect(existsSync(join(dir, PLAIN_FILE))).toBe(false);
});

it("Try again while it is signing out does not open the session again", async () => {
	await signedIn();
	refuse.open = DURABLE_FILE;
	await launch();
	const buttons = await press();
	let answer = () => {};
	mockSignOut = () => new Promise((resolve) => (answer = resolve));
	await confirm(
		buttons.map((b) => ({ ...b, onPress: () => void b.onPress?.() })),
	);
	refuse = {};
	await actOf(async () => live.retryStore());
	await wait(100);
	expect(live.state.status).toBe("notReady");
	await actOf(async () => answer());
	await expectGone(theirs);
});

it("a plain sign-out keeps the unsent changes, and a token that stays is ended by the next start", async () => {
	await signedIn();
	phone.secrets.failing.delete = true;
	let done: boolean | undefined;
	await actOf(async () => {
		done = await live.signOut();
	});
	expect(done).toBe(false);
	phone.secrets.failing.delete = false;
	await launch();
	await expectGone([unsent, ...theirs]);
});

it("a plain sign-out clears this account's reads and keeps the unsent changes", async () => {
	await signedIn();
	// The profile can be lost from the cache while the app runs.
	await mockDevice.current.store.delete(`cache:${BASE}:me`);
	let done: boolean | undefined;
	await actOf(async () => {
		done = await live.signOut();
	});
	expect(done).toBe(true);
	expect(cached()).toEqual([]);
	await expectGone([unsent, ...theirs]);
});

it.each([
	["token", tokenKey(BASE)],
	["encryption keys", KEYS_ITEM],
])(
	"only the %s cannot be deleted: not done, and gone at the next start",
	async (_what, item) => {
		await signedIn();
		const { delete: remove } = phone.secrets;
		phone.secrets.delete = async (name) => {
			if (name === item) throw new Error("keystore");
			await remove(name);
		};
		let done: boolean | undefined;
		await actOf(async () => {
			done = await live.signOut({ discardUnsynced: "mine" });
		});
		expect(done).toBe(false);
		expect(secrets().has(item)).toBe(true);
		phone.secrets.delete = remove;
		await launch();
		await expectGone(theirs);
	},
);

it("a write to the queue that is under way does not land after the queue was cleared", async () => {
	await signedIn();
	const { store } = mockDevice.current;
	const { get } = store;
	store.get = async (key) => {
		const value = await get(key);
		if (key.startsWith("outbox:"))
			await new Promise((resolve) => setTimeout(resolve, 50));
		return value;
	};
	await actOf(async () => {
		void live.local?.outbox.markFailed("mine", "offline");
		void live.signOut({ discardUnsynced: "mine" });
	});
	await wait(1000);
	store.get = get;
	await expectGone(theirs);
});

const signOut = async (discardUnsynced?: Discard) => {
	let done: boolean | undefined;
	await actOf(async () => {
		done = await live.signOut({ discardUnsynced });
	});
	return done;
};

it("a full disk with the store open: the files stay, the session goes, and the next start drops this account's rows only", async () => {
	for (const discard of ["mine", "everyone"] as const) {
		await signedIn();
		refuse.full = true;
		expect(await signOut(discard)).toBe(false);
		expect(live.state).toEqual({ status: "signedOut", expired: false });
		expect(queued()).toEqual([...mine, ...theirs].sort());
		expect(secrets().has(tokenKey(BASE))).toBe(false);
		expect(secrets().has(KEYS_ITEM)).toBe(false);
		refuse = {};
		await launch();
		await expectGone(theirs);
	}
});

it("a store that shuts after the count: the question named this account only, so nobody else's changes go", async () => {
	await signedIn();
	phone.damage(DURABLE_FILE, theirs[1] ?? "");
	await launch();
	refuse.open = DURABLE_FILE;
	// The damaged row makes the store open its file again.
	await mockDevice.current.store.get(theirs[1] ?? "").catch(() => undefined);
	expect(await signOut("mine")).toBe(false);
	expect(queued()).toEqual([...mine, ...theirs].sort());
	refuse = {};
	await launch();
	await expectGone(theirs);
});

/** A phone of its own for each step the app dies at, until `work` outlives them all. */
async function dyingAtEachStep(
	work: () => Promise<unknown>,
	check: (before: () => void) => Promise<void>,
) {
	let ended = 0;
	for (let at = 1, dead = true; dead; at += 1) {
		await actOf(async () => tree?.unmount());
		tree = null;
		for (const driver of drivers) closeQuietly(driver);
		drivers = [];
		removeDir(dir);
		dir = tempDir();
		phone = cipherFake(dir);
		mockPhone.current = phone;
		mockMe = async () => ME;
		await signedIn();
		death = { at, steps: 0 };
		await work();
		dead = death.steps >= at;
		await launch();
		ended += 1;
		// Only the first deaths, before anything was noted, may change nothing.
		await check(() => {
			expect(ended).toBe(1);
			ended = 0;
		});
	}
	expect(ended).toBeGreaterThan(15);
}

it.each([
	["mine" as const, theirs],
	["keep" as const, [unsent, ...theirs].sort()],
	["delete" as const, theirs],
])(
	"whichever step the app dies at, the next start has all of the account or ends exactly this sign-out (%s)",
	async (what, kept) => {
		let deleted = false;
		await dyingAtEachStep(
			async () => {
				if (what !== "delete")
					return signOut(what === "mine" ? what : undefined);
				await actOf(async () => {
					await live
						.deleteAccount(async () => {
							deleted = true;
							mockMe = async () => Promise.reject({ status: 401 });
						})
						.catch(() => undefined);
				});
			},
			async (before) => {
				if (live.state.status === "signedIn") {
					before();
					expect(deleted).toBe(false);
					expect(queued()).toEqual([...mine, ...theirs].sort());
					return;
				}
				expect([queued(), cached(), live.state.status]).toEqual([
					kept,
					[],
					"signedOut",
				]);
				expect(secrets().has(tokenKey(BASE))).toBe(false);
				expect(secrets().has(KEYS_ITEM)).toBe(false);
				// The discarded change is not there to be sent by whoever signs in next.
				mockMe = async () => ME;
				await actOf(async () => {
					await live.signIn("ana@example.com", "typed");
				});
				expect(live.state.status).toBe("signedIn");
				expect(queued()).toEqual(kept);
			},
		);
	},
	60_000,
);

it("the same for a store that does not open: it still asks, or everything is gone", async () => {
	await dyingAtEachStep(
		async () => {
			phone.files.set(DURABLE_FILE, "someone else's key");
			const { at } = death;
			await launch();
			death = { at, steps: 0 };
			await signOut("everyone");
		},
		async (before) => {
			if (live.state.status === "notReady") {
				// The files are all there still; the person can say yes again.
				before();
				expect(queued()).toEqual([...mine, ...theirs].sort());
				return;
			}
			expect([live.state.status, queued(), cached()]).toEqual([
				"signedOut",
				[],
				[],
			]);
			expect(secrets().has(tokenKey(BASE))).toBe(false);
			expect(secrets().has(KEYS_ITEM)).toBe(false);
			expect(live.baseUrl).toBe(BASE);
		},
	);
}, 60_000);

it("a queue that cannot be cleared yet still says whose it is at the next start", async () => {
	await signedIn();
	refuse.open = DURABLE_FILE;
	await launch();
	const buttons = await press();
	// It opens before the yes, and only the profile can say who was signed in.
	refuse = { full: DURABLE_FILE };
	await confirm(buttons);
	expect(queued()).toEqual([...mine, ...theirs].sort());
	refuse = {};
	await launch();
	await expectGone(theirs);
});

it("a wipe does not lose what else is to be finished, also after Change server", async () => {
	await signedIn();
	await mockDevice.current.store.delete(`cache:${BASE}:me`);
	mockMe = async () => Promise.reject(new Error("offline"));
	await launch();
	const { delete: remove } = phone.secrets;
	phone.secrets.delete = async (name) => {
		if (name === tokenKey(BASE)) throw new Error("keystore");
		await remove(name);
	};
	expect(await signOut("everyone")).toBe(false);
	expect(queued()).toEqual([]);
	await actOf(async () => server.disconnect());
	phone.secrets.delete = remove;
	await launch();
	expect(secrets().has(tokenKey(BASE))).toBe(false);
});

it("a sign-out that is finished leaves no note of whose it was", async () => {
	await signedIn();
	expect(await signOut("mine")).toBe(true);
	const note = await mockDevice.current.store.get("app:leaving");
	expect(note).toContain("done");
	expect(note).not.toContain(ME.id);
	expect(secrets().has("retrospend.leaving")).toBe(false);
});

it("a sign-in waits for the discard it would undo", async () => {
	await signedIn();
	refuse.full = true;
	await signOut("mine");
	let step: { status: string } | undefined;
	const signIn = () =>
		actOf(async () => {
			step = await live.signIn("ana@example.com", "typed");
		});
	await signIn();
	expect(step).toMatchObject({ status: "error" });
	expect(live.state.status).toBe("signedOut");
	refuse = {};
	await signIn();
	expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	expect(queued()).toEqual(theirs);
	// Finished once, it is not run again over what comes after.
	await live.local?.outbox.enqueue(create("new"));
	await launch();
	expect(live.state.status).toBe("signedIn");
	expect(queued()).toHaveLength(3);
});

it("a note the keystore brings back after it was finished is not run again", async () => {
	await signedIn();
	refuse.full = true;
	await signOut("mine");
	const note = secrets().get("retrospend.leaving") ?? "";
	expect(note).toContain(ME.id);
	refuse = {};
	await launch();
	await actOf(async () => {
		await live.signIn("ana@example.com", "typed");
	});
	await live.local?.outbox.enqueue(create("new"));
	secrets().set("retrospend.leaving", note);
	await launch();
	expect(live.state.status).toBe("signedIn");
	expect(queued()).toHaveLength(3);
});

it("Change server after a sign-out that was not finished: the old server's token goes at the next start", async () => {
	await signedIn();
	const { delete: remove } = phone.secrets;
	phone.secrets.delete = async (name) => {
		if (name === tokenKey(BASE)) throw new Error("keystore");
		await remove(name);
	};
	expect(await signOut("mine")).toBe(false);
	await actOf(async () => server.disconnect());
	expect(secrets().has(tokenKey(BASE))).toBe(true);
	phone.secrets.delete = remove;
	await launch();
	expect(live.baseUrl).toBeNull();
	expect(secrets().has(tokenKey(BASE))).toBe(false);
	expect(secrets().has(KEYS_ITEM)).toBe(false);
});

describe("a row on a damaged page", () => {
	it("is said to stay while another account has rows in the file, and is never listed", async () => {
		await signedIn();
		phone.damage(DURABLE_FILE, unsent, "stuck");
		await launch();
		expect(await signOut("mine")).toBe(false);
		expect(queued()).toEqual([unsent, ...theirs].sort());
		await launch();
		// It does not stand in the way of a sign-in.
		await actOf(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(live.state.status).toBe("signedIn");
		expect(await live.local?.outbox.all()).toEqual([]);
	});

	it("of somebody else is not said to be this person's", async () => {
		await signedIn();
		await mockDevice.current.store.set(`discarded:${theirs[1]}`, "1");
		expect(await signOut("mine")).toBe(true);
		expect(queued()).toEqual(theirs);
	});

	it("goes with the file when nobody else has rows in it", async () => {
		await signedIn();
		await mockDevice.current.store.commit(theirs.map((key) => [key, null]));
		phone.damage(DURABLE_FILE, unsent, "stuck");
		await launch();
		expect(await signOut("mine")).toBe(true);
		await expectGone();
	});
});

it("a session whose profile is lost asks for everyone's changes, and a yes takes them", async () => {
	await signedIn();
	await mockDevice.current.store.delete(`cache:${BASE}:me`);
	mockMe = async () => Promise.reject(new Error("offline"));
	await launch();
	expect(live.state).toMatchObject({ status: "signedIn", me: null });
	await expect(live.unsyncedCount()).rejects.toThrow("whose");
	expect(await signOut()).toBe(false);
	expect(queued()).toEqual([...mine, ...theirs].sort());
	secrets().set(tokenKey(BASE), "t");
	await launch();
	expect(await signOut("everyone")).toBe(true);
	await expectGone();
});

describe("deleting the account", () => {
	const gone = async () => Promise.reject({ status: 401 });
	const lost = async () => {
		throw new Error("Network request failed");
	};
	const remove = (work: () => Promise<void>) =>
		actOf(async () => {
			await live.deleteAccount(work).catch(() => undefined);
		});

	it("takes this account's changes with it and says so when something stays", async () => {
		await signedIn();
		await remove(async () => undefined);
		await expectGone(theirs);
	});

	it("whose answer never came is finished once the server says the session is gone", async () => {
		await signedIn();
		await remove(lost);
		expect(live.state.status).toBe("signedIn");
		mockMe = gone;
		await launch();
		expect(live.state).toEqual({ status: "signedOut", expired: true });
		expect(queued()).toEqual(theirs);
		expect(cached()).toEqual([]);
		expect(secrets().has(KEYS_ITEM)).toBe(false);
	});

	it.each([
		["the server answers for it at the next start", lost, true],
		["the server refused", async () => Promise.reject({ status: 400 }), false],
	])(
		"that did not happen costs nothing, also when the session ends later: %s",
		async (_why, answer, again) => {
			await signedIn();
			await remove(answer);
			if (again) await launch();
			mockMe = gone;
			await launch();
			expect(live.state.status).toBe("signedOut");
			expect(queued()).toEqual([...mine, ...theirs].sort());
		},
	);

	it("is not asked for while it cannot be noted", async () => {
		await signedIn();
		refuse.full = true;
		phone.secrets.failing.set = true;
		const work = jest.fn(async () => undefined);
		await remove(work);
		expect(work).not.toHaveBeenCalled();
		expect(live.state.status).toBe("signedIn");
	});
});
