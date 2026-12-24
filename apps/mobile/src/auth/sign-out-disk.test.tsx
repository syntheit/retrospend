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
import { engineScope } from "@/data/engine-db/names";
import { create } from "@/data/outboxFixtures";
import { accountScope } from "@/data/scope";
import { FIRST_RUN_KEY } from "@/data/store";
import { loadMessages } from "@/lib/i18n";
import { type CipherFake, cipherFake } from "../../test/cipherFake";
import type { Tree } from "../../test/harness";
import { nodeDriver, removeDir, tempDir } from "../../test/nodeSqlite";
import { StoreNotOpen } from "./StoreNotOpen";
import { ServerConnectionProvider } from "./server-connection";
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
		checkStore: () => device().check(),
		wipeStore: () => device().wipe(),
	};
});
jest.mock("@/lib/secure-store", () => {
	const secrets = () => mockPhone.current.secrets;
	return {
		secureStore: {
			getItemAsync: (k: string) => secrets().get(k),
			setItemAsync: (k: string, v: string) => secrets().set(k, v),
			deleteItemAsync: (k: string) => secrets().delete(k),
		},
	};
});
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
let refuse: { open?: string; remove?: boolean };
let live: ReturnType<typeof useSession>;
let tree: Tree | null = null;
let processes = 0;

function App() {
	live = useSession();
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
	processes += 1;
	const { openFile, deleteFile } = phone.deps;
	mockDevice.current = createDeviceStore(
		{
			...phone.deps,
			openFile: (name) => {
				if (name === refuse.open)
					throw Object.assign(new Error("unable to open"), { errcode: 14 });
				return openFile(name);
			},
			deleteFile: (name) => !refuse.remove && deleteFile(name),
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
const queued = () => onDisk(DURABLE_FILE).filter((k) => /^outbox:/.test(k));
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
	await live.local?.cache.write("home", 1, { spent: 1 });
	await mockDevice.current.store.set(`outbox:${OTHER}:0000000001:theirs`, "{}");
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
	expect(queued()).toHaveLength(2);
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
	expect(text).toContain("may lose changes");
	mockAlert.mockClear();
	return buttons ?? [];
};
const confirm = (buttons: Button[]) =>
	actOf(async () => {
		await buttons.find((b) => b.style === "destructive")?.onPress?.();
	});

/** Nothing of the account is left, and nothing comes back later or at the next start. */
async function expectGone(theirs: string[] = []) {
	await wait(5000);
	expect(live.state).toEqual({ status: "signedOut", expired: false });
	const look = () => ({
		queue: queued(),
		cache: cached(),
		token: secrets().has(tokenKey(BASE)),
		keys: secrets().has(KEYS_ITEM),
	});
	const nothing = { queue: theirs, cache: [], token: false, keys: false };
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
	mockMe = async () => ME;
	mockSignOut = async () => undefined;
	mockAlert.mockClear();
	mockRecord.mockClear();
});
afterEach(async () => {
	await actOf(async () => tree?.unmount());
	tree = null;
	jest.useRealTimers();
	jest.restoreAllMocks();
	removeDir(dir);
});

const theirs = [`outbox:${OTHER}:0000000001:theirs`];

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
	expect(mockAlert.mock.calls[0]?.[1]).toContain("stays on this phone");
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
	await actOf(async () => live.signOut({ discardUnsynced: true }));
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
	await expectGone([`outbox:${MINE}:0000000001:mine`, ...theirs]);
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
	await expectGone([`outbox:${MINE}:0000000001:mine`, ...theirs]);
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
			done = await live.signOut({ discardUnsynced: true });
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
		void live.signOut({ discardUnsynced: true });
	});
	await wait(1000);
	store.get = get;
	await expectGone(theirs);
});
