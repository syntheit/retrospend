import type { Platform as PlatformType } from "react-native";
import { type CipherFake, cipherFake } from "../../test/cipherFake";
import { removeDir, tempDir } from "../../test/nodeSqlite";
import { rowsIn, seedPlain } from "../../test/storeDisk";
import type * as SqliteStore from "./sqlite-store";

// The app's own store as sqlite-store.ts puts it together. What the store does
// with each setting is device-store.test.ts; here is which settings a build of
// the app gives it.

let mockPhone: CipherFake;
jest.mock("./engine-db/app-deps", () => ({
	appOpenDeps: () => mockPhone.deps,
}));
jest.mock("./engine-db/expo-driver", () => ({
	listExpoFiles: () => mockPhone.deps.listFiles(),
	renameExpoFile: (name: string, to: string) =>
		mockPhone.deps.renameFile(name, to),
}));
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({ record: async () => undefined }),
}));

const SCOPE = "https://srv.example|u1";
const isDev = __DEV__;
let dir: string;
beforeEach(() => {
	dir = tempDir();
});
afterEach(() => {
	Object.assign(globalThis, { __DEV__: isDev });
	removeDir(dir);
});

/** The app starts, as the build it is, on this kind of phone. */
function start(
	build: "release" | "development",
	os: "ios" | "android" = "ios",
) {
	Object.assign(globalThis, { __DEV__: build === "development" });
	jest.resetModules();
	const { Platform } = require("react-native") as {
		Platform: typeof PlatformType;
	};
	Object.defineProperty(Platform, "OS", { value: os, configurable: true });
	return (require("./sqlite-store") as typeof SqliteStore).phoneStore;
}

it("a release build without a cipher keeps nothing, where a development build uses a plain file", async () => {
	mockPhone = cipherFake(dir, { cipher: false });
	seedPlain(dir, { old: "kept" });
	await expect(start("release").createAccount(SCOPE)).rejects.toThrow();
	// The file of an older build is still all there is.
	expect(rowsIn(dir, "ExpoSQLiteStorage")).toEqual(["old"]);
	expect(mockPhone.deps.listFiles().join()).not.toMatch(/-(queue|cache)\.db/);

	const store = await start("development").createAccount(SCOPE);
	await store.durable.set("a", "1");
	expect(await store.durable.get("a")).toBe("1");
});

it("only an iPhone's keystore is believed when it has no key for files that are there: Android says the same of one it cannot read", async () => {
	for (const [os, aside] of [
		["android", 0],
		["ios", 2],
	] as const) {
		mockPhone = cipherFake(dir);
		const first = await start("release", os).createAccount(SCOPE);
		await first.durable.set("a", "1");
		for (const name of [...mockPhone.secrets.values.keys()])
			if (name.includes("account")) mockPhone.secrets.values.delete(name);
		const again = start("release", os);
		// A sign-in the server took: what cannot be opened gives way to new files.
		await again.createAccount(SCOPE, true).catch(() => undefined);
		const names = mockPhone.deps.listFiles();
		expect(names.filter((n) => n.startsWith("aside-"))).toHaveLength(aside);
		removeDir(dir);
		dir = tempDir();
	}
});
