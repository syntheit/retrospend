import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Every secret of the app goes through secure-store.ts, so what it hands the
// native module decides whether a secret leaves the phone in a backup. The
// module below is the native half alone: expo-secure-store's own code runs.

const mockCalls: { call: string; name: string; options: unknown }[] = [];
jest.mock("expo-secure-store/build/ExpoSecureStore", () => {
	const items = new Map<string, string>();
	const note = (call: string, name: string, options: unknown) =>
		mockCalls.push({ call, name, options });
	const get = (call: string) => (name: string, options: unknown) => {
		note(call, name, options);
		return items.get(name) ?? null;
	};
	const set =
		(call: string) => (value: string, name: string, options: unknown) => {
			note(call, name, options);
			items.set(name, value);
		};
	return {
		__esModule: true,
		default: {
			// Each its own number, as on an iPhone.
			AFTER_FIRST_UNLOCK: 0,
			AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
			ALWAYS: 2,
			WHEN_PASSCODE_SET_THIS_DEVICE_ONLY: 3,
			ALWAYS_THIS_DEVICE_ONLY: 4,
			WHEN_UNLOCKED: 5,
			WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
			getValueWithKeyAsync: get("read"),
			getValueWithKeySync: get("readSync"),
			setValueWithKeyAsync: set("write"),
			setValueWithKeySync: set("writeSync"),
			deleteValueWithKeyAsync: (name: string, options: unknown) => {
				note("delete", name, options);
				items.delete(name);
			},
		},
	};
});

import { createTokenStore } from "@/auth/token-store";
import { keystore } from "@/data/engine-db/keystore";
import { protectionState } from "@/protection/state";
import { secureStore } from "./secure-store";

/** AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY, as the module above numbers it. */
const THIS_PHONE_ONLY = { keychainAccessible: 1 };

beforeEach(() => {
	mockCalls.length = 0;
});

it("every call names the class that no backup and no new phone gets, and that is readable with the phone locked", async () => {
	await secureStore.setItemAsync("a", "1");
	secureStore.setItem("b", "2");
	expect(await secureStore.getItemAsync("a")).toBe("1");
	expect(secureStore.getItem("b")).toBe("2");
	await secureStore.deleteItemAsync("a");
	expect(mockCalls).toEqual(
		["write a", "writeSync b", "read a", "readSync b", "delete a"].map(
			(what) => {
				const [call, name] = what.split(" ");
				return { call, name, options: THIS_PHONE_ONLY };
			},
		),
	);
	// A function added here is one this test has to call.
	expect(Object.keys(secureStore)).toHaveLength(mockCalls.length);
});

it("so do the owners of a session's token, a database's key and what was seen protected", async () => {
	await createTokenStore("https://srv.example").set("t");
	await keystore.set("retrospend.account.x", "k");
	await protectionState.learn("https://srv.example|u1", { protection: "ON" });
	const writes = mockCalls.filter(({ call }) => call === "write");
	expect(writes.length).toBeGreaterThanOrEqual(5);
	for (const { options } of writes) expect(options).toEqual(THIS_PHONE_ONLY);
});

it("nothing else in the app reaches the keystore's module", () => {
	const app = join(__dirname, "../..");
	const reaches = ["src", "app", "modules"].flatMap((folder) =>
		readdirSync(join(app, folder), { recursive: true, encoding: "utf8" })
			.filter((file) => /\.[jt]sx?$/.test(file) && !/\.test\./.test(file))
			.map((file) => join(folder, file))
			.filter((file) =>
				/(from|import|require\()\s*["'](expo-secure-store|react-native-keychain)|["']ExpoSecureStore["']/.test(
					readFileSync(join(app, file), "utf8"),
				),
			),
	);
	expect(reaches).toEqual(["src/lib/secure-store.ts"]);
});
