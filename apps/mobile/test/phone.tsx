/// <reference types="node" />
import { readdirSync } from "node:fs";
import type { Send } from "@retrospend/api-client";
import { IntlProvider } from "use-intl";
import { SetAsideNotice } from "@/auth/SetAsideNotice";
import { StoreNotOpen } from "@/auth/StoreNotOpen";
import {
	ServerConnectionProvider,
	useServerConnection,
} from "@/auth/server-connection";
import { SessionProvider, type SessionState, useSession } from "@/auth/session";
import { type TokenStore, tokenKey } from "@/auth/token-store";
import { accountKeyName, type PhoneStore } from "@/data/device-store";
import type { SqlDriver } from "@/data/engine-db/driver";
import { engineScope } from "@/data/engine-db/names";
import { closeQuietly } from "@/data/engine-db/open";
import { accountScope } from "@/data/scope";
import { createScreenChoices } from "@/data/screen-choices";
import { loadMessages } from "@/lib/i18n";
import { type CipherFake, cipherFake } from "./cipherFake";
import type { Tree } from "./harness";
import { removeDir, tempDir } from "./nodeSqlite";
import { fileOf, rowsIn, startStore } from "./storeDisk";

// A whole phone for tests of the session (not a test itself): the app's own
// session and store over a fake disk and keystore, and a server that says what
// the test tells it. Every mock such a test needs is here, so there is one
// place to extend. A test imports it first with a line of its own,
// `import "<path>/test/phone"`, which the import sorter leaves in its place.

const renderer = require("react-test-renderer");
const act: (work: () => Promise<unknown>) => Promise<void> = renderer.act;

export const BASE = "https://srv.example";
export const ME = { id: "u1", name: "Ana" };
export const MINE = accountScope(BASE, ME.id);
export const OTHER = accountScope(BASE, "u2");
export const KEYS_ITEM = "retrospend.protection.keys";
export const SERVER_ITEM = "retrospend.serverUrl";
export const TOKEN = tokenKey(BASE);

type Button = { style?: string; onPress?: () => unknown };

function fresh() {
	const dir = tempDir();
	return {
		dir,
		phone: cipherFake(dir),
		/** The store of the running app. */
		store: null as unknown as PhoneStore,
		choices: createScreenChoices(),
		/** What the disk refuses: opening one file, deleting any, taking a new row (`full`), any write at all (`true`) or rows only ("new rows"). */
		refuse: {} as {
			open?: string;
			remove?: boolean;
			full?: true | "new rows";
		},
		/** Counts what the app asks of the disk and the keystore; from `at` on, the process is dead. */
		death: { at: Number.POSITIVE_INFINITY, steps: 0 },
		/** An iPhone's keystore; an Android phone's says "nothing" of an item it cannot read too. */
		missingIsGone: true,
		/** What GET /me answers. */
		me: (async () => ME) as () => Promise<unknown>,
		serverSignOut: jest.fn(async () => undefined),
		/** The server ends the session of this token. */
		endSession: jest.fn(async (_token: string) => undefined),
		/** What a sign-in that stopped at a code left behind goes. */
		clearLocal: jest.fn(async () => undefined),
		/** The server's answer to a sign-in; a yes brings `newToken`. */
		signIn: jest.fn(
			async (): Promise<{ status: string; reason?: string }> => ({
				status: "signedIn",
			}),
		),
		/** The token that a yes brings. */
		newToken: "t2",
		/** What a sign-in's password opened (auth-api.ts takeUnlock). */
		unlock: null as { wipe(): void } | null,
		keys: jest.fn(
			async (): Promise<unknown> => ({
				createdAt: "2026-12-24T10:00:00.000Z",
			}),
		),
		openKeys: jest.fn(async (_input?: unknown): Promise<unknown> => ({})),
		clientOptions: null as {
			newIdempotencyKey?: () => string;
			fetch?: Send;
		} | null,
		/** An iPhone that may show notifications, once `supported`. */
		push: {
			supported: false,
			register: jest.fn(async (_device: unknown) => ({ id: "device" })),
			/** iOS gives the address, which can take a while. */
			token: async () => "ab".repeat(32),
		},
		/** What the system keeps outside the app: the reminders that will fire, and a share nobody opened. */
		outside: {
			reminders: [] as string[],
			/** Notifications the system shows, by platform: only one of them is real on a phone. */
			shown: [] as string[],
			share: null as string | null,
			schedule: jest.fn(async (_reminders: { key: string }[]) => undefined),
			/** iOS has a function for it; on Android the share is read away. */
			ios: true,
		},
		/** iOS stops taking this phone's pushes. */
		unregister: jest.fn(async () => undefined),
		/** Files the app exported, and pictures it picked. */
		sweepExports: jest.fn((_how?: { evenInUse?: boolean }) => undefined),
		sweep: jest.fn(async (_keep: string | null) => undefined),
		wipeEngine: jest.fn(async () => undefined),
		/** What the app recorded of its errors, and of a stopped turn-on. */
		log: [] as string[],
		record: jest.fn(async (_kind: string, _error: unknown) => undefined),
		alert: jest.fn(
			(_title: string, _text?: string, _b?: Button[]) => undefined,
		),
	};
}
export const world = fresh();
function mockWorld() {
	return world;
}
const step = () => {
	world.death.steps += 1;
	if (world.death.steps >= world.death.at) throw new Error("died");
};
const mockStep = async () => step();

jest.mock("@/data/sqlite-store", () => ({
	get phoneStore() {
		return mockWorld().store;
	},
	get deviceStore() {
		return mockWorld().store.device;
	},
	get screenChoices() {
		return mockWorld().choices;
	},
	accountStore: (scope: string) => mockWorld().store.accountStore(scope),
	signedInAccount: () => mockWorld().store.signedInAccount(),
}));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: (k: string) =>
			mockStep().then(() => mockWorld().phone.secrets.get(k)),
		setItemAsync: (k: string, v: string) =>
			mockStep().then(() => mockWorld().phone.secrets.set(k, v)),
		deleteItemAsync: (k: string) =>
			mockStep().then(() => mockWorld().phone.secrets.delete(k)),
	},
}));
const mockClient = () => ({
	push: {
		register: (device: unknown) => mockWorld().push.register(device),
		remove: async () => ({ ok: true }),
	},
	platform: { me: () => mockWorld().me() },
	protection: {
		keys: () => mockWorld().keys(),
		openKeys: (input: unknown) => mockWorld().openKeys(input),
	},
});
type MockRoute = (path: string[], input: unknown, o: object) => unknown;
jest.mock("@retrospend/api-client", () => ({
	// Who is signed in is asked the way the app asks it. Where the other calls
	// go is account-api.test.ts; here they all go out.
	clientOver: (route: MockRoute) => ({
		...mockClient(),
		platform: { me: () => route(["platform", "me"], undefined, {}) },
	}),
	callOn: () => undefined,
	isPublicRoute: () => false,
	isWriteRoute: () => false,
	createRetrospendClient: (
		options: NonNullable<typeof world.clientOptions>,
	) => {
		// The account's own client, not the one that asks whose a token is.
		if ("newIdempotencyKey" in options) mockWorld().clientOptions = options;
		return mockClient();
	},
}));
// What opens a protected account's rows has its own test (protection/lifecycle.test.ts).
jest.mock("@/protection/open-account", () => ({
	openAccount: async () => {
		throw new Error("not in this test");
	},
	unsentOf: async () => 0,
}));
jest.mock("expo-network", () => ({
	addNetworkStateListener: () => ({ remove: () => undefined }),
}));
jest.mock("@/crypto/native", () => ({ getPrimitives: async () => ({}) }));
jest.mock("@retrospend/api-contract", () => ({}));
jest.mock("expo-crypto", () => ({ randomUUID: () => "key-1" }));
jest.mock("@/auth/auth-api", () => ({
	createAuthApi: (_baseUrl: string, tokens: TokenStore) => ({
		clearLocal: () => mockWorld().clearLocal(),
		endSession: (token: string) => mockWorld().endSession(token),
		signOut: () => mockWorld().serverSignOut(),
		signIn: async () => {
			const step = await mockWorld().signIn();
			if (step.status === "signedIn") await tokens.set(mockWorld().newToken);
			return step;
		},
		takeUnlock: () => mockWorld().unlock,
	}),
}));
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({
		clear: async () => {
			mockWorld().log = [];
		},
		keepStop: async () => undefined,
		record: (kind: string, error: unknown) => mockWorld().record(kind, error),
	}),
}));
jest.mock("@/features/settings/security/exportFiles", () => ({
	sweepExports: (how?: { evenInUse?: boolean }) =>
		mockWorld().sweepExports(how),
}));
jest.mock("@/push/apns", () => ({
	apns: {
		get supported() {
			return mockWorld().push.supported;
		},
		permission: async () => "granted",
		setupCategories: async () => undefined,
		deviceToken: () => mockWorld().push.token(),
		schedule: async (reminders: { key: string }[]) => {
			await mockWorld().outside.schedule(reminders);
			mockWorld().outside.reminders = reminders.map(({ key }) => key);
		},
		dismissShown: async () => {
			mockWorld().outside.shown = [];
		},
		unregister: () => mockWorld().unregister(),
	},
}));
jest.mock("../modules/surfaces", () => ({
	get RetrospendSurfaces() {
		const { outside } = mockWorld();
		return {
			consumePending: () => {
				const { share } = outside;
				outside.share = null;
				return share;
			},
			...(outside.ios && {
				clearShared: () => {
					outside.share = null;
				},
			}),
		};
	},
}));
jest.mock("@/push/local", () => ({
	local: { supported: false, dismissShown: () => undefined },
}));
jest.mock("@/push/background", () => ({
	startPolling: async () => undefined,
	stopPolling: async () => undefined,
}));
jest.mock("@/data/engine-db/sweep", () => ({
	sweepEngineDbs: (keep: string | null) => mockWorld().sweep(keep),
	wipeEngineOf: () => mockWorld().wipeEngine(),
}));
jest.mock("@/ui/alert", () => ({
	showAlert: (title: string, text?: string, buttons?: Button[]) =>
		mockWorld().alert(title, text, buttons),
}));

/** The app's session as of the latest render, and every state it rendered. */
export let live: ReturnType<typeof useSession>;
export let server: ReturnType<typeof useServerConnection>;
export const seen: SessionState[] = [];
let tree: Tree | null = null;
let drivers: SqlDriver[] = [];

function App() {
	live = useSession();
	server = useServerConnection();
	seen.push(live.state);
	return live.state.status === "notReady" ? (
		<StoreNotOpen onRetry={live.retryStore} />
	) : null;
}

export const doing = (work: () => Promise<unknown>) => act(work);
export const wait = (ms: number) =>
	act(async () => {
		await jest.advanceTimersByTimeAsync(ms);
	});

/** The process ends: what it had open is closed, and rolled back. */
async function kill() {
	await act(async () => tree?.unmount());
	tree = null;
	for (const driver of drivers) closeQuietly(driver);
	drivers = [];
}

/** The disk and the keystore as the app reaches them: they refuse what the test says, and count every call. */
function deps() {
	const { phone } = world;
	const { openFile, deleteFile, secrets } = phone.deps;
	const write = (sql: string) => {
		step();
		const { full } = world.refuse;
		if (full && (full === true ? /^(INSERT|DELETE)/ : /^INSERT/).test(sql))
			throw Object.assign(new Error("disk is full"), { errcode: 13 });
	};
	return {
		...phone.deps,
		secrets: {
			get: async (name: string) => {
				step();
				return secrets.get(name);
			},
			set: async (name: string, value: string) => {
				step();
				await secrets.set(name, value);
			},
			// As keystore.ts does it: what is not deleted is written over.
			delete: async (name: string) => {
				step();
				await secrets.delete(name).catch(() => secrets.set(name, ""));
			},
		},
		openFile: (name: string): SqlDriver => {
			step();
			if (name === world.refuse.open)
				throw Object.assign(new Error("unable to open"), { errcode: 14 });
			const driver = openFile(name);
			drivers.push(driver);
			return {
				...driver,
				exec: (sql) => {
					write(sql);
					driver.exec(sql);
				},
				runMany: (sql, lists) => {
					if (lists.length > 0) write(sql);
					driver.runMany(sql, lists);
				},
				runAsync: async (sql, params) => {
					write(sql);
					await driver.runAsync(sql, params);
				},
			};
		},
		deleteFile: (name: string) => {
			world.death.steps += 1;
			return (
				world.death.steps < world.death.at &&
				!world.refuse.remove &&
				deleteFile(name)
			);
		},
	};
}

/** The app starts, over whatever the disk and the keystore hold. */
export async function launch(settle = 100) {
	await kill();
	world.death = { at: Number.POSITIVE_INFINITY, steps: 0 };
	world.store = startStore(
		{ deps: deps() },
		undefined,
		false,
		world.missingIsGone,
	);
	world.choices = createScreenChoices();
	seen.length = 0;
	await act(async () => {
		tree = renderer.create(
			<ServerConnectionProvider>
				<SessionProvider>
					<IntlProvider locale="en" messages={loadMessages("en")}>
						<App />
						<SetAsideNotice />
					</IntlProvider>
				</SessionProvider>
			</ServerConnectionProvider>,
		);
	});
	if (settle) await wait(settle);
}

/** A new phone, on which the app has run before and the server is saved. */
export async function newPhone() {
	await kill();
	removeDir(world.dir);
	Object.assign(world, fresh());
	world.phone.secrets.values.set(SERVER_ITEM, BASE);
	await startStore(world.phone).device.set("app:first-run", "2026-10-01");
}

/** The words of the question, and its buttons, after a press on the last button of the screen. */
export async function press(): Promise<{ text?: string; buttons: Button[] }> {
	const button = tree?.root
		.findAll(
			(n) =>
				n.props.accessibilityRole === "button" &&
				typeof n.props.onPress === "function",
		)
		.at(-1);
	world.alert.mockClear();
	const onPress = button?.props.onPress as (() => void) | undefined;
	await act(async () => onPress?.());
	const [, text, buttons] = world.alert.mock.calls[0] ?? [];
	world.alert.mockClear();
	return { text, buttons: buttons ?? [] };
}
export const agree = (buttons: Button[]) =>
	act(async () => {
		await buttons.find((b) => b.style === "destructive")?.onPress?.();
	});

/** The Keychain item the key holder writes (src/protection/key-holder.ts). */
export const storedKeys = (userId = ME.id, change: string | null = null) =>
	JSON.stringify({
		v: 1,
		change,
		publicKey: "A".repeat(43),
		account: engineScope(BASE, userId),
		createdAt: "2026-12-24T10:00:00.000Z",
		accountKey: "A".repeat(43),
		collectionKeys: [["00112233445566778899aabbccddeeff", "A".repeat(43)]],
	});

export const secrets = () => world.phone.secrets.values;
/** The account's key item: a key, "left", or nothing. */
export const keyItem = (scope: string) => secrets().get(accountKeyName(scope));
/** The keys of the rows in the account's file, whether or not the app could open it. */
export const held = (scope: string, kind: "queue" | "cache" = "queue") =>
	rowsIn(world.dir, fileOf(world.phone, scope, kind));
export const files = () => readdirSync(world.dir);

beforeEach(() => {
	jest.useFakeTimers();
	jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
	await kill();
	jest.useRealTimers();
	jest.restoreAllMocks();
	removeDir(world.dir);
	Object.assign(world, fresh());
});

export type { CipherFake };
