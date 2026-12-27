import { act, renderHook, world } from "../../../test/harness";
import { announceStoreChange } from "../entry/events";
import { DEFAULT_FILTER } from "./filter";
import { useActivity } from "./useActivity";

jest.mock("expo-router", () => ({
	useFocusEffect: (effect: () => (() => void) | undefined) =>
		require("react").useEffect(effect, [effect]),
}));

const row = (id: string) => ({ id, date: "2026-10-05" });
const list = jest.fn(async ({ cursor }: { cursor?: string }) => ({
	items: [row(cursor ? "b" : "a")],
	nextCursor: cursor ? null : "more",
	dayTotals: null,
}));

it("a store that changes by itself keeps the pages that are loaded", async () => {
	world.api = { expenses: { list } } as never;
	const { result } = await renderHook(() => useActivity(DEFAULT_FILTER));
	await act(async () => result.current.loadMore());
	const ids = () =>
		result.current.state.status === "ready"
			? result.current.state.data.items.map((i) => i.id)
			: [];
	expect(ids()).toEqual(["a", "b"]);
	await act(async () => announceStoreChange());
	expect(ids()).toEqual(["a", "b"]);
});

it("a store that changes by itself reads page one again when it is all there is", async () => {
	list.mockClear();
	world.api = { expenses: { list } } as never;
	await renderHook(() => useActivity(DEFAULT_FILTER));
	const before = list.mock.calls.length;
	await act(async () => announceStoreChange());
	expect(list.mock.calls.length).toBe(before + 1);
});
