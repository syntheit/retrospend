import { Platform } from "react-native";
import { destroyItem, saveItem } from "./secure-items";

// expo-secure-store 58 on Android: `setItemAsync` drops the answer of the
// disk write and `getItemAsync` answers from memory, but `deleteItemAsync`
// writes the whole file again and rejects when that fails.

/** Android's shared preferences: what the process sees, and what is on the disk. */
function keystore() {
	const memory = new Map<string, string>();
	let disk = new Map<string, string>();
	const state = { full: false };
	const write = () => {
		if (state.full) return false;
		disk = new Map(memory);
		return true;
	};
	return {
		state,
		onDisk: (name: string) => disk.get(name) ?? null,
		names: () => [...disk.keys()],
		setItemAsync: async (name: string, value: string) => {
			memory.set(name, value);
			write();
		},
		deleteItemAsync: async (name: string) => {
			memory.delete(name);
			if (!write()) throw new Error("Could not delete the item");
		},
	};
}

const os = Platform.OS;
beforeEach(() => {
	Platform.OS = "android";
});
afterEach(() => {
	Platform.OS = os;
});

it("an item that did not reach the disk is not saved, although Android says nothing", async () => {
	const store = keystore();
	await saveItem("key", "1", store);
	expect(store.onDisk("key")).toBe("1");
	store.state.full = true;
	await expect(saveItem("key", "2", store)).rejects.toThrow();
	expect(store.onDisk("key")).toBe("1");
});

it("leaves nothing beside the item", async () => {
	const store = keystore();
	await saveItem("key", "1", store);
	await saveItem("other", "1", store);
	expect(store.names()).toEqual(["key", "other"]);
});

it("destroying rejects while the disk still holds the item", async () => {
	const store = keystore();
	await saveItem("key", "1", store);
	store.state.full = true;
	await expect(destroyItem("key", store)).rejects.toThrow();
	expect(store.onDisk("key")).toBe("1");
	store.state.full = false;
	await destroyItem("key", store);
	expect(store.onDisk("key")).toBeNull();
});

it("an item that cannot be deleted is written over with nothing", async () => {
	Platform.OS = "ios";
	const held = new Map([["key", "1"]]);
	await destroyItem("key", {
		setItemAsync: async (name, value) => {
			held.set(name, value);
		},
		deleteItemAsync: async () => {
			throw new Error("Keychain");
		},
	});
	expect(held.get("key")).toBe("");
});
