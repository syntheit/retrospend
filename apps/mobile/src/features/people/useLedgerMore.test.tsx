import "../../../test/harness";
import { announceEntryChange } from "@/features/entry/events";
import { act, flush, renderHook, world } from "../../../test/harness";
import { useLedgerMore } from "./useLedgerMore";

// The ledger opened by "Show all" is read again after a change, so its rows
// never stay old under a new balance.

const PERSON = { type: "guest", id: "g1" } as const;

/** A ledger of `ids`, two rows a page. */
function server(ids: string[]) {
	const now = { ids };
	const ledger = jest.fn(async ({ cursor }: { cursor?: string }) => {
		const from = Number(cursor ?? 0);
		return {
			items: now.ids.slice(from, from + 2).map((id) => ({ id })),
			nextCursor: from + 2 < now.ids.length ? String(from + 2) : null,
		};
	});
	world.api = { people: { ledger } } as never;
	return { now, ledger };
}

const open = async () => {
	const hook = await renderHook(() => useLedgerMore(PERSON));
	const ids = () => hook.result.current.rows?.map((r) => r.id) ?? null;
	const run = async (act_: () => unknown) => {
		await act(async () => {
			act_();
		});
		await flush();
	};
	return { ...hook, ids, run };
};

it("asks nothing when it was never opened", async () => {
	const { ledger } = server(["a", "b", "c"]);
	const { ids, run } = await open();
	await run(announceEntryChange);
	expect(ledger).not.toHaveBeenCalled();
	expect(ids()).toBeNull();
});

it("reads a whole ledger to its end again, keeping the old rows meanwhile", async () => {
	const { now, ledger } = server(["a", "b", "c", "d"]);
	const { result, ids, run } = await open();
	await run(() => result.current.loadAll());
	await run(() => result.current.loadMore());
	expect(ids()).toEqual(["a", "b", "c", "d"]);

	now.ids = ["new", "a", "b", "c", "d"];
	const answer = ledger.getMockImplementation();
	let release = () => {};
	ledger.mockImplementationOnce(async (input) => {
		await new Promise<void>((done) => {
			release = done;
		});
		return (answer as NonNullable<typeof answer>)(input);
	});
	await run(announceEntryChange);
	expect(ids()).toEqual(["a", "b", "c", "d"]);

	await run(release);
	expect(ids()).toEqual(["new", "a", "b", "c", "d"]);
	expect(result.current.hasMore).toBe(false);
});

it("reads only as many rows as were showing", async () => {
	const { now, ledger } = server(["a", "b", "c", "d"]);
	const { result, ids, run } = await open();
	await run(() => result.current.loadAll());
	ledger.mockClear();

	now.ids = ["new", "a", "b", "c", "d"];
	await run(announceEntryChange);

	expect(ids()).toEqual(["new", "a"]);
	expect(result.current.hasMore).toBe(true);
	expect(ledger).toHaveBeenCalledTimes(1);
});

it("drops an answer asked for before the change", async () => {
	const { ledger } = server(["new"]);
	let release = () => {};
	ledger.mockImplementationOnce(async () => {
		await new Promise<void>((done) => {
			release = done;
		});
		return { items: [{ id: "old" }], nextCursor: null };
	});
	const { result, ids, run } = await open();
	await run(() => result.current.loadAll());
	await run(announceEntryChange);
	await run(release);
	expect(ids()).toEqual(["new"]);
});
