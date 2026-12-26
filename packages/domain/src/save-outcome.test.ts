import { describe, expect, it, vi } from "vitest";
import type { EditFields } from "./edit-rebase";
import {
	changedFields,
	isUnheard,
	readUntilKnown,
	settleSave,
} from "./save-outcome";

describe("whether anybody can tell how a save ended", () => {
	const v1 = (status: number, code: string) =>
		Object.assign(new Error(), { status, code, data: { status, code } });
	const web = (httpStatus: number, code: string) =>
		Object.assign(new Error(), { data: { code, httpStatus, path: "x" } });

	it("the app's own answer tells, whatever its status", () => {
		for (const error of [
			v1(409, "expense_changed"),
			v1(503, "busy"),
			v1(500, "internal"),
			v1(401, "unauthenticated"),
			web(409, "CONFLICT"),
			web(500, "INTERNAL_SERVER_ERROR"),
		])
			expect(isUnheard(error)).toBe(false);
	});

	it("no answer, a gateway's and one still being written do not", () => {
		for (const error of [
			new TypeError("Network request failed"),
			// What the client makes of a proxy's page: a status and no document.
			...[408, 502, 503, 504].map((status) =>
				Object.assign(new Error(), { status, code: "BAD_GATEWAY" }),
			),
			Object.assign(new Error(), {
				status: 502,
				code: "BAD_GATEWAY",
				data: "<html>",
			}),
			v1(409, "idempotency_in_progress"),
			undefined,
		])
			expect(isUnheard(error)).toBe(true);
	});
});

interface Draft {
	title: string;
	amount: string;
	/** Null: the server picks. */
	rate: string | null;
}
const FIELDS: EditFields<Draft, keyof Draft> = {
	title: { names: ["title"], saved: (d) => d.title.trim() },
	amount: { names: ["amount"], saved: (d) => Number(d.amount) },
	rate: {
		names: ["rate"],
		saved: (d) => d.rate,
		isOpen: (d) => d.rate === null,
	},
};
const opened: Draft = { title: "Kiosk", amount: "20", rate: "blue" };
const settle = (
	mine: Partial<Draft>,
	now: Partial<Draft>,
	{
		isSameRow = false,
		from = opened,
		pressed = [],
	}: { isSameRow?: boolean; from?: Draft; pressed?: Partial<Draft>[] } = {},
) =>
	settleSave(
		{ fields: FIELDS },
		{ opened: from, mine: { ...from, ...mine }, now: { ...opened, ...now } },
		{
			isSameRow,
			// What was on the screen at each press of Save.
			changed: pressed.reduce<(keyof Draft)[]>(
				(before, at) =>
					changedFields(
						{ fields: FIELDS },
						{ opened: from, mine: { ...from, ...at } },
						before,
					),
				[],
			),
		},
	);

describe("the row read after a save nobody can tell of", () => {
	it("holds what is on the screen: saved, also written another way", () => {
		expect(settle({ amount: "30" }, { amount: "30.00" }).kind).toBe("saved");
	});

	it("is the one the form opened with: not saved, or not yet", () => {
		const same = { isSameRow: true };
		expect(settle({ amount: "30" }, {}, same).kind).toBe("old");
		// An account's name moves without its version.
		expect(settle({ amount: "30" }, { title: "Bar" }, same).kind).toBe("moved");
	});

	it("a value typed back after it was sent stays, and is named; also from the press before the last", () => {
		const typedBack = { draft: { amount: "20" }, both: ["amount"] };
		expect(
			settle({}, { amount: "30" }, { pressed: [{ amount: "30" }] }),
		).toMatchObject(typedBack);
		const pressed = [{ amount: "30" }, { title: "Bar" }];
		expect(
			settle({ title: "Bar" }, { title: "Bar", amount: "30" }, { pressed }),
		).toMatchObject(typedBack);
	});

	it("what only another device changed follows the row and is no part of the save", () => {
		const pressed = [{ amount: "30" }];
		const theirs = { title: "Bar" };
		expect(
			settle({ amount: "30" }, { ...theirs, amount: "30" }, { pressed }).kind,
		).toBe("saved");
		expect(
			settle({ amount: "40" }, { ...theirs, amount: "30" }, { pressed }),
		).toMatchObject({
			draft: { title: "Bar", amount: "40" },
			both: ["amount"],
		});
	});

	it("a rate the server picked is the one that was left to it, a picked one is not", () => {
		const from = { title: "", amount: "", rate: null };
		const typed = { title: "Kiosk", amount: "20" };
		expect(settle(typed, { rate: "blue" }, { from }).kind).toBe("saved");
		// Left to it, it also follows beside something that differs.
		expect(settle(typed, { amount: "30" }, { from })).toMatchObject({
			draft: { rate: "blue", amount: "20" },
			both: ["amount"],
		});
		expect(
			settle({ ...typed, rate: "mep" }, { rate: "blue" }, { from }),
		).toMatchObject({ draft: { rate: "mep" }, both: ["rate"] });
	});
});

describe("the reads after a save nobody can tell of", () => {
	/** Time that only passes when `pass` says so. */
	function clock() {
		let now = 0;
		let waits: { at: number; done: () => void }[] = [];
		return {
			wait: (ms: number) =>
				new Promise<void>((done) => waits.push({ at: now + ms, done })),
			async pass(ms: number) {
				now += ms;
				const due = waits.filter((w) => w.at <= now);
				waits = waits.filter((w) => w.at > now);
				for (const w of due) w.done();
				for (let i = 0; i < 10; i++) await Promise.resolve();
			},
		};
	}
	const start = (
		read: () => Promise<string>,
		over: { isOpen?: () => boolean; once?: boolean } = {},
	) => {
		const time = clock();
		const reads = vi.fn(read);
		const settled = vi.fn((row: string) => row === "new");
		const end = { state: undefined as string | null | undefined };
		void readUntilKnown({
			read: reads,
			settle: settled,
			isOpen: () => true,
			wait: time.wait,
			...over,
		}).then((state) => {
			end.state = state;
		});
		return { time, reads, settled, end };
	};

	it("an old row is no proof: it is read again, and a save that lands in between is seen", async () => {
		let row = "old";
		const { time, reads, end } = start(async () => row);
		await time.pass(0);
		expect(reads).toHaveBeenCalledTimes(1);
		expect(end.state).toBeUndefined();
		row = "new";
		await time.pass(2_000);
		expect(reads).toHaveBeenCalledTimes(2);
		expect(end.state).toBe("known");
	});

	it("it ends after three", async () => {
		const { time, reads, end } = start(async () => "old");
		for (const ms of [0, 2_000, 5_000, 60_000]) await time.pass(ms);
		expect(reads).toHaveBeenCalledTimes(3);
		expect(end.state).toBe("old");
	});

	it("a read that hangs ends in waiting, and its late answer does nothing", async () => {
		let answer = (_row: string) => {};
		const { time, settled, end } = start(
			() =>
				new Promise((done) => {
					answer = done;
				}),
		);
		await time.pass(9_999);
		expect(end.state).toBeUndefined();
		await time.pass(1);
		expect(end.state).toBe("waiting");
		answer("new");
		await time.pass(0);
		expect(settled).not.toHaveBeenCalled();
	});

	it("a read that fails waits, one for a refused save is not repeated, and a closed form gets nothing", async () => {
		const failed = start(() => Promise.reject(new Error("offline")));
		await failed.time.pass(0);
		expect(failed.end.state).toBe("waiting");
		const once = start(async () => "old", { once: true });
		await once.time.pass(0);
		expect(once.end.state).toBe("old");
		let isOpen = true;
		const closed = start(
			async () => {
				isOpen = false;
				return "new";
			},
			{ isOpen: () => isOpen },
		);
		await closed.time.pass(0);
		expect(closed.settled).not.toHaveBeenCalled();
		expect(closed.end.state).toBeNull();
	});
});
