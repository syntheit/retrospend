import type { PersonalStore } from "@retrospend/device-server";
import { subscribeEntryChanges } from "@/features/entry/events";
import { isFresh, loadShared } from "@/features/read/readLedger";
import { localStore } from "./local-store";

function fakeStore(partial = false) {
	const listeners = new Set<() => void>();
	const store: PersonalStore = {
		read: async () => ({ ok: true, value: null }),
		write: async () => ({ ok: true, value: null }),
		answerTo: async () => null,
		sync: async () => ({ pulled: 0, sent: 0, issues: 0, status: "ok" }),
		notes: {
			all: async () => [],
			set: async () => undefined,
			delete: async () => undefined,
		},
		report: async () => undefined,
		isPartial: async () => partial,
		unreadCategoryOf: async () => null,
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	const change = () => {
		for (const tell of listeners) tell();
	};
	return { store, change };
}
const answered = async (name: string) => {
	await loadShared(
		null,
		{ name, schema: 1 },
		async () => 1,
		() => undefined,
	);
	return isFresh(null, name);
};

afterEach(() => localStore.close());

it("a change in the open store makes every read stale; a closed store's change does not", async () => {
	const { store, change } = fakeStore();
	localStore.open("a", store);
	expect(await answered("home")).toBe(true);
	change();
	expect(isFresh(null, "home")).toBe(false);

	expect(await answered("home")).toBe(true);
	localStore.close();
	change();
	expect(isFresh(null, "home")).toBe(true);
});

it("a change also has an open page read again, once per change", () => {
	const { store, change } = fakeStore();
	const reload = jest.fn();
	const stop = subscribeEntryChanges(reload);
	localStore.open("a", store);
	change();
	expect(reload).toHaveBeenCalledTimes(1);
	localStore.close();
	change();
	expect(reload).toHaveBeenCalledTimes(1);
	stop();
});

it("belongs to one account, and a new one replaces it", () => {
	const [a, b] = [fakeStore().store, fakeStore().store];
	localStore.open("a", a);
	expect([localStore.of("a"), localStore.of("b")]).toEqual([a, null]);
	localStore.open("b", b);
	expect([localStore.of("a"), localStore.of("b")]).toEqual([null, b]);
});

it("says of the open account alone that its rows may be incomplete", async () => {
	expect(await localStore.isPartial("a")).toBe(false);
	localStore.open("a", fakeStore(true).store);
	expect(await localStore.isPartial("a")).toBe(true);
	expect(await localStore.isPartial("b")).toBe(false);
	localStore.open("a", fakeStore().store);
	expect(await localStore.isPartial("a")).toBe(false);
});
