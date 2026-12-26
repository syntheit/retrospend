import { existsSync } from "node:fs";
import { join } from "node:path";
import { ME_CACHE } from "@/auth/restore";
import { createReadCache, STICKY_CACHE_NAMES } from "@/data/cache";
import { engineFileName, engineScope } from "@/data/engine-db/names";
import { openEncrypted } from "@/data/engine-db/open";
import { createOutbox } from "@/data/outbox";
import { phoneStore, screenChoices } from "@/data/sqlite-store";
import type { AccountStore } from "@/data/store";
import { captureScreen } from "@/features/feedback/screenshot";
import { readRecents, rememberSearch } from "@/features/search/recents";
import {
	exportFile,
	whilePicking,
} from "@/features/settings/security/exportFiles";
import { cipherFake } from "../../test/cipherFake";
import { disk } from "../../test/fileSystem";
import { removeDir, tempDir } from "../../test/nodeSqlite";
import { clearPlainCopies, copiesAreIn, forgetCleared } from "./plain-copies";
import { protectionState } from "./state";

// Protection comes on, here or on another phone: every plain copy this phone
// keeps is seeded for real (the encrypted store and engine files on disk, the
// export folder, the shared note), and the state's owner is only told "ON".

const BASE = "https://money.example.test";
const SCOPE = `${BASE}|u1`;
const ENGINE = engineScope(BASE, "u1");

let mockPhone: ReturnType<typeof cipherFake>;
jest.mock("@/data/engine-db/app-deps", () => ({
	appOpenDeps: () => ({
		secrets: {
			get: (n: string) => mockPhone.deps.secrets.get(n),
			set: (n: string, v: string) => mockPhone.deps.secrets.set(n, v),
			delete: (n: string) => mockPhone.deps.secrets.delete(n),
		},
		random: (n: number) => mockPhone.deps.random(n),
		openFile: (n: string) => mockPhone.deps.openFile(n),
		deleteFile: (n: string) => mockPhone.deps.deleteFile(n),
		log: () => undefined,
	}),
}));
jest.mock("@/data/engine-db/keystore", () => ({
	keystore: {
		get: (n: string) => mockPhone.deps.secrets.get(n),
		set: (n: string, v: string) => mockPhone.deps.secrets.set(n, v),
		delete: (n: string) => mockPhone.deps.secrets.delete(n),
	},
}));
jest.mock("@/data/engine-db/expo-driver", () => ({
	deleteExpoFile: (n: string) => mockPhone.deps.deleteFile(n),
	listExpoFiles: () => mockPhone.deps.listFiles(),
}));
jest.mock("@/lib/secure-store", () => {
	const items = new Map<string, string>();
	return {
		secureStore: {
			getItemAsync: async (k: string) => items.get(k) ?? null,
			setItemAsync: async (k: string, v: string) => void items.set(k, v),
		},
	};
});

const mockShared = { note: "", files: [] as string[] };
jest.mock("../../modules/surfaces", () => ({
	RetrospendSurfaces: {
		clearShared: () => {
			mockShared.note = "";
			mockShared.files = [];
		},
	},
}));

/** Notifications the system shows. */
let mockNotices: string[] = [];
let mockRefuses = false;
jest.mock("@/push/shown", () => ({
	dismissShown: async () => {
		if (mockRefuses) throw new Error("not now");
		mockNotices = [];
	},
}));

jest.mock("expo-file-system", () => require("../../test/fileSystem"));
jest.mock("react-native-view-shot", () => ({
	captureScreen: async () => {
		require("../../test/fileSystem").disk.set("tmp/shot.jpg", "pixels");
		return "tmp/shot.jpg";
	},
}));

/** The pictures the app showed, which the system keeps. */
let mockShown: string[] = [];
let mockIsStuck = false;
jest.mock("../../modules/app-cover/urlCache", () => ({
	UrlCache: {
		empty: async () => {
			if (mockIsStuck) throw new Error("not yet");
			mockShown = [];
		},
	},
}));

let dir: string;
beforeAll(() => {
	dir = tempDir();
	mockPhone = cipherFake(dir);
});
afterAll(() => removeDir(dir));

let store: AccountStore;
let cache: ReturnType<typeof createReadCache>;
beforeAll(async () => {
	store = await phoneStore.createAccount(SCOPE);
	await screenChoices.show(store);
	cache = createReadCache(store.cache, SCOPE, undefined, {
		build: "1",
		sticky: STICKY_CACHE_NAMES,
	});
});
const engineFile = () => existsSync(join(dir, engineFileName(ENGINE)));

async function seed() {
	await cache.write("home", 1, { title: "Secret lunch" });
	await cache.write("expenses.list", 1, [{ title: "Secret lunch" }]);
	await cache.write("home.later", 1, ["x"]);
	await cache.write(ME_CACHE.name, 1, { id: "u1" });
	rememberSearch("Secret lunch");
	expect(readRecents()).toContain("Secret lunch");
	(await openEncrypted(mockPhone.deps, ENGINE))?.close();
	exportFile("wealth.csv").create();
	expect(await captureScreen()).toBe("cache/exports/shot.jpg");
	disk.set("cache/ImagePicker/me.jpg", "me");
	mockShown = ["bank.webp"];
	mockNotices = ["$1,200.00 is due"];
	mockShared.note = '{"text":"Secret lunch"}';
	mockShared.files = ["receipt.jpg"];
	expect(engineFile()).toBe(true);
}

/** What is left, from the disk where there is one. */
const left = async () => ({
	cached: await store.cache.keys(`cache:${SCOPE}:`),
	recents: readRecents(),
	engine: engineFile(),
	files: [...disk.keys()],
	shown: mockShown,
	notices: mockNotices,
	shared: { ...mockShared },
});
const NOTHING = {
	// The person's own choices, and who is signed in: without it nothing opens offline.
	cached: [`cache:${SCOPE}:home.later`, `cache:${SCOPE}:${ME_CACHE.name}`],
	recents: [],
	engine: false,
	// The picker's own folder, empty.
	files: [],
	shown: [],
	notices: [],
	shared: { note: "", files: [] },
};

it("removes every plain copy the moment the account is known to be protected, and keeps the unsent writes and the person's own choices", async () => {
	await seed();
	copiesAreIn(SCOPE, store);
	const outbox = createOutbox(store.durable, SCOPE);
	await outbox.enqueue({
		clientId: "e1",
		entity: "expenses",
		kind: "create",
		targetId: "e1",
		baseVersion: null,
		payload: { title: "Secret lunch" },
	});
	await protectionState.learn(SCOPE, { protection: "OFF" });
	expect((await left()).cached).toHaveLength(4);

	await protectionState.learn(SCOPE, { protection: "ON" });
	// Nobody else asks for it: the state's owner does.
	for (let i = 0; i < 50 && mockShown.length > 0; i++)
		await new Promise((done) => setTimeout(done, 10));
	expect(await left()).toEqual(NOTHING);
	expect(await outbox.pending()).toHaveLength(1);
});

it("runs once, goes on at the next start when it was cut short, and again after protection was turned off", async () => {
	// Protected and cleared: what the person searches for now stays.
	rememberSearch("rent");
	await clearPlainCopies(SCOPE);
	expect(readRecents()).toEqual(["rent"]);

	await forgetCleared(SCOPE);
	await seed();
	const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
	const full = jest
		.spyOn(store.cache, "delete")
		.mockRejectedValue(new Error("full"));
	await clearPlainCopies(SCOPE);
	expect((await left()).cached).toHaveLength(4);
	full.mockRestore();
	mockIsStuck = true;
	await clearPlainCopies(SCOPE);
	expect((await left()).shown).toEqual(["bank.webp"]);
	mockIsStuck = false;
	warn.mockRestore();
	await clearPlainCopies(SCOPE);
	expect(await left()).toEqual(NOTHING);
});

it("a system that does not take the notifications away keeps nothing else, and is asked again", async () => {
	await forgetCleared(SCOPE);
	await seed();
	const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
	mockRefuses = true;
	await clearPlainCopies(SCOPE);
	expect(await left()).toEqual({ ...NOTHING, notices: ["$1,200.00 is due"] });
	mockRefuses = false;
	warn.mockRestore();
	// The cache that is not emptied keeps no notification either.
	mockIsStuck = true;
	const quiet = jest.spyOn(console, "warn").mockImplementation(() => undefined);
	await clearPlainCopies(SCOPE);
	mockIsStuck = false;
	quiet.mockRestore();
	expect((await left()).notices).toEqual([]);
	await clearPlainCopies(SCOPE);
	expect(await left()).toEqual(NOTHING);
});

it("takes a picked picture whose pick never ended, as when Android starts the screen anew under it", async () => {
	await forgetCleared(SCOPE);
	void whilePicking(() => new Promise<void>(() => {}));
	await seed();
	await clearPlainCopies(SCOPE);
	expect(await left()).toEqual(NOTHING);
});
