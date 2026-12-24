import { Platform } from "react-native";
import { secureStore } from "./secure-store";

// Writing and taking away keystore items for certain. On Android
// expo-secure-store says nothing when a value it was given did not reach the
// disk (it answers from memory until the process ends), but its delete does
// say so, for everything written before it. On iOS both already tell.

type Items = Pick<typeof secureStore, "setItemAsync" | "deleteItemAsync">;

let probes = 0;

/** Rejects when what was written to the keystore so far is not on the disk. */
async function onDisk(store: Items): Promise<void> {
	if (Platform.OS !== "android") return;
	// A name of its own each time: Android 7 writes only when something changed.
	probes += 1;
	const probe = `retrospend.probe.${probes}`;
	await store.setItemAsync(probe, "1");
	await store.deleteItemAsync(probe);
}

/** Saves the item, and rejects when it was not saved for good. */
export async function saveItem(
	name: string,
	value: string,
	store: Items = secureStore,
): Promise<void> {
	await store.setItemAsync(name, value);
	await onDisk(store);
}

/** Takes away what the item holds: deleted, or written over with nothing when the keystore does not delete. Rejects when it does neither. */
export async function destroyItem(
	name: string,
	store: Items = secureStore,
): Promise<void> {
	await store.deleteItemAsync(name).catch(() => saveItem(name, "", store));
}
