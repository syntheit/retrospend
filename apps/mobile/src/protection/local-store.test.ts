import type { PersonalStore } from "@retrospend/device-server";
import { isFresh, loadShared } from "@/features/read/readLedger";
import { localStore } from "./local-store";

function fakeStore() {
	const listeners = new Set<() => void>();
	const store: PersonalStore = {
		read: async () => ({ ok: true, value: null }),
		write: async () => ({ ok: true, value: null }),
		sync: async () => ({ pulled: 0, sent: 0, issues: 0, status: "ok" }),
		notes: {
			all: async () => [],
			set: async () => undefined,
			delete: async () => undefined,
		},
		report: async () => undefined,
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

it("belongs to one account, and a new one replaces it", () => {
	const [a, b] = [fakeStore().store, fakeStore().store];
	localStore.open("a", a);
	expect([localStore.of("a"), localStore.of("b")]).toEqual([a, null]);
	localStore.open("b", b);
	expect([localStore.of("a"), localStore.of("b")]).toEqual([null, b]);
});
