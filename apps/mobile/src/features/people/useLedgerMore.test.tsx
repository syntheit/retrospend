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

/** Holds the next answer of `ledger` until the returned call. */
function hold(ledger: ReturnType<typeof server>["ledger"]) {
	const answer = ledger.getMockImplementation() as NonNullable<
		ReturnType<typeof ledger.getMockImplementation>
	>;
	let release = () => {};
	ledger.mockImplementationOnce(async (input) => {
		await new Promise<void>((done) => {
			release = done;
		});
		return answer(input);
	});
	return () => release();
}

it.each(["the re-read", "the tapped page"])(
	"does not show more with the old cursor, when %s would answer first",
	async (first) => {
		const { now, ledger } = server(["a", "b", "c"]);
		const { result, ids, run } = await open();
		await run(() => result.current.loadAll());

		now.ids = ["new", "a", "b", "c"];
		ledger.mockClear();
		const reread = hold(ledger);
		await run(announceEntryChange);
		const tapped = hold(ledger);
		await run(() => result.current.loadMore());
		for (const release of first === "the re-read"
			? [reread, tapped]
			: [tapped, reread])
			await run(release);
		// The re-read's request alone: the tap sent none.
		expect(ledger).toHaveBeenCalledTimes(1);
		expect(ids()).toEqual(["new", "a"]);

		// The button is back: the next tap goes on from the new cursor.
		ledger.mockReset();
		ledger.mockResolvedValue({ items: [{ id: "b" }], nextCursor: null });
		await run(() => result.current.loadMore());
		expect(ledger).toHaveBeenCalledWith(
			expect.objectContaining({ cursor: "2" }),
		);
		expect(ids()).toEqual(["new", "a", "b"]);
	},
);

it("shows more again after a re-read that failed", async () => {
	const { ledger } = server(["a", "b", "c"]);
	const { result, ids, run } = await open();
	await run(() => result.current.loadAll());
	ledger.mockRejectedValueOnce(new Error("offline"));
	await run(announceEntryChange);
	await run(() => result.current.loadMore());
	expect(ids()).toEqual(["a", "b", "c"]);
});

it("asks for the largest page, and no more once the page is gone", async () => {
	const { ledger } = server(["a", "b", "c", "d"]);
	const { result, run, unmount } = await open();
	await run(() => result.current.loadAll());
	await run(() => result.current.loadMore());
	ledger.mockClear();
	const release = hold(ledger);
	await run(announceEntryChange);
	expect(ledger).toHaveBeenCalledWith(expect.objectContaining({ limit: 200 }));
	unmount();
	await run(release);
	expect(ledger).toHaveBeenCalledTimes(1);
});
