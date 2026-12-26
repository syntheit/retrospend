import type { RetrospendClient } from "@retrospend/api-client";
import { invalidateReads } from "@/features/read/readLedger";
import {
	act,
	find,
	flush,
	mount,
	press,
	pressStarting,
	type Tree,
	type,
	words,
	world,
} from "../../../test/harness";
import { EntryComposer } from "./EntryComposer";

// An expense that changes on another device while its edit is open, over a fake
// server that refuses a stale `updatedAt` as the real one does
// (src/server/api/v1/expenses/__tests__/expenses-stamps.pg.test.ts). Whatever
// the person did not touch stays as the other device left it, and what both
// changed is on the screen before anything is written.

jest.mock(
	"@/ui/CurrencyPicker",
	() => require("../../../test/native").currencyPickerMock,
);
jest.mock(
	"./CategoryPicker",
	() => require("../../../test/native").categoryPickerMock,
);
jest.mock(
	"@/ui/Segmented",
	() => require("../../../test/native").segmentedMock,
);
jest.mock("@/ui/Sheet", () => require("../../../test/native").sheetMock);
jest.mock("@/ui/Menu", () => require("../../../test/native").menuMock);
jest.mock(
	"@/ui/PickerSheet",
	() => require("../../../test/native").pickerSheetMock,
);

const ars = (minor: number) => ({ minor, currency: "ARS" });
const person = (id: string, name: string) => ({
	type: "user",
	id,
	name,
	imageUrl: null,
});
const share = (id: string, name: string, minor: number) => ({
	...person(id, name),
	share: ars(minor),
	percentage: null,
	units: null,
	verification: "ACCEPTED",
});

type Row = Record<string, unknown> & { updatedAt: string };
type Body = Record<string, unknown>;

const problem = (status: number, code: string) =>
	Object.assign(new Error(code), { status, code, data: { status, code } });

/** One saved expense, `mine` or `split`, and what was asked of it. */
function server(kind: "expenses" | "shared-expenses") {
	const seen: { route: string; body: Body; key?: string }[] = [];
	/** What the server stored for each key, and answers again. */
	const answers = new Map<string, { undo: string }>();
	let minute = 0;
	const stamp = () =>
		`2026-11-10T12:${String(++minute).padStart(2, "0")}:00.000Z`;
	const plain = {
		id: "e1",
		kind: "expense",
		title: "Lunch",
		amount: ars(1000),
		home: null,
		rateType: null,
		rate: null,
		date: "2026-11-09",
		categoryId: "cafe",
		location: null,
		description: null,
		amortizeOver: null,
		excludeFromAnalytics: false,
	};
	const split = {
		id: "e1",
		title: "Lunch",
		amount: ars(1000),
		date: "2026-11-09",
		notes: null,
		splitMode: "EQUAL",
		project: null,
		category: { id: "cafe", name: "Cafe", color: "teal" },
		paidBy: person("me1", "Sofía"),
		splits: [share("me1", "Sofía", 500), share("lucia1", "Lucía", 500)],
		canEdit: true,
	};
	const state = {
		row: {
			...(kind === "expenses" ? plain : split),
			updatedAt: stamp(),
		} as Row,
		/** The connection drops after a write was answered. */
		offline: false,
		/** How a write ends for the phone, after it was stored or before. */
		loses: null as { error: Error; isStored: boolean } | null,
	};
	const refuse = (body: Body) => {
		if (
			body.expectedUpdatedAt &&
			body.expectedUpdatedAt !== state.row.updatedAt
		)
			throw problem(409, "expense_changed");
	};
	const routes = {
		get: async () => {
			if (state.offline) throw new TypeError("Network request failed");
			return state.row;
		},
		previewUpdate: async (body: Body) => {
			seen.push({ route: "preview", body });
			refuse(body);
			// The session's client takes any POST for a write (auth/session.tsx).
			invalidateReads();
			return { changes: [], unchanged: [], unavailable: [] };
		},
		update: async (
			body: Body,
			{ context }: { context: { idempotencyKey: string } },
		) => {
			const key = context.idempotencyKey;
			seen.push({ route: "update", body, key });
			const before = answers.get(key);
			if (before) return before;
			if (state.loses?.isStored === false) throw state.loses.error;
			refuse(body);
			state.row = {
				...state.row,
				title: body.title ?? body.description,
				amount: ars(Math.round(Number(body.amount) * 100)),
				updatedAt: stamp(),
			};
			const answer = { undo: `undo-${answers.size + 1}` };
			answers.set(key, answer);
			if (state.loses) throw state.loses.error;
			return answer;
		},
		undo: async () => ({}),
		list: async () => ({ items: [], nextCursor: null }),
	};
	const none = async () => ({ items: [], nextCursor: null });
	world.api = {
		categories: {
			list: async () => ({
				items: ["Cafe", "Groceries"].map((name) => ({
					id: name.toLowerCase(),
					name,
					color: "amber",
					icon: null,
					tone: 3,
					excludeByDefault: false,
					expenseCount: 1,
				})),
				nextCursor: null,
			}),
		},
		people: { list: async () => ({ people: [] }) },
		currencies: {
			list: async () => ({ items: [{ code: "ARS", rateTypes: [] }] }),
		},
		budget: { verdict: async () => null, month: async () => null },
		entry: { catalog: async () => ({ places: [] }) },
		projects: { list: none },
		expenses: routes,
		"shared-expenses": routes,
	} as unknown as RetrospendClient;
	return {
		seen,
		state,
		/** The other device saves. */
		elsewhere(change: Body) {
			state.row = { ...state.row, ...change, updatedAt: stamp() };
		},
		written: () => seen.filter((s) => s.route === "update"),
		previewed: () => seen.filter((s) => s.route === "preview"),
	};
}

async function openEdit(shared = false) {
	const onDone = jest.fn();
	const tree = await mount(
		<EntryComposer
			editId="e1"
			editShared={shared}
			initialMode="expense"
			onDone={onDone}
		/>,
	);
	await settle();
	return { tree, onDone };
}
/** Past the wait for typing to stop, the answer, the read after it and the next dry run. */
async function settle() {
	for (let i = 0; i < 2; i++) {
		await act(async () => {
			jest.advanceTimersByTime(400);
		});
		await flush();
	}
}
async function save(tree: Tree) {
	press(tree, "Save expense");
	await settle();
}
/** What stands above the button, outside the form. */
const said = (tree: Tree) => {
	const note = tree.root.findAll((n) => n.props.testID === "sheet.note")[0];
	return note ? words({ ...tree, root: note }) : null;
};
const UPDATED =
	"This expense changed since you opened it, so its details were updated.";

beforeEach(() => {
	jest.useFakeTimers({ now: new Date("2026-11-10T15:00:00Z") });
	const { Dimensions } = require("react-native");
	jest
		.spyOn(Dimensions, "get")
		.mockReturnValue({ width: 390, height: 844, scale: 3, fontScale: 1 });
});
afterEach(() => {
	jest.useRealTimers();
	jest.restoreAllMocks();
});

describe.each([
	["your own expense", "expenses", "title"],
	["a split expense", "shared-expenses", "description"],
] as const)("%s", (_what, kind, title) => {
	const isShared = kind === "shared-expenses";

	it("a new title leaves the amount another device saved meanwhile", async () => {
		const other = server(kind);
		const { tree, onDone } = await openEdit(isShared);
		type(tree, "Title", "Team lunch");
		await settle();
		// 10 when it was opened, 20 since. The dry run on the screen is of 10.
		other.elsewhere({ amount: ars(2000) });
		await save(tree);
		expect(onDone).not.toHaveBeenCalled();
		expect(world.toast.show).not.toHaveBeenCalled();
		expect(other.state.row).toMatchObject({
			title: "Lunch",
			amount: ars(2000),
		});
		expect(words(tree)).toContain(UPDATED);
		expect(words(tree)).toContain("20");
		// The dry run of what Save would write now.
		expect(other.previewed().at(-1)?.body).toMatchObject({
			[title]: "Team lunch",
			amount: "20.00",
		});

		await save(tree);
		expect(onDone).toHaveBeenCalledTimes(1);
		expect(other.state.row).toMatchObject({
			title: "Team lunch",
			amount: ars(2000),
		});
		act(() => tree.unmount());
	});

	it("an amount both changed is shown before anything is written, and the person's is saved after it", async () => {
		const other = server(kind);
		const { tree } = await openEdit(isShared);
		await typeAmount(tree, "30");
		other.elsewhere({ amount: ars(2000) });
		await save(tree);
		expect(other.state.row.amount).toEqual(ars(2000));
		expect(words(tree)).toContain(
			"Saving replaces what changed since you opened it: ARS 20.00.",
		);
		await save(tree);
		expect(other.state.row.amount).toEqual(ars(3000));
		act(() => tree.unmount());
	});
});

/** Taps the amount, clears the keypad and types. */
async function typeAmount(tree: Tree, digits: string) {
	pressStarting(tree, "Amount");
	for (let i = 0; i < 5; i++) {
		// The keypad's; the menu has a Delete too, before it.
		const key = find(
			tree,
			(p) =>
				p.accessibilityLabel === "Delete" && typeof p.onPress === "function",
		).at(-1);
		if (!key) throw new Error("no keypad");
		act(() => (key.props.onPress as () => void)());
	}
	for (const digit of digits) press(tree, digit);
	await settle();
}

it("a pull that brings the other change shows it before Save is pressed", async () => {
	const other = server("expenses");
	const { tree } = await openEdit();
	type(tree, "Title", "Team lunch");
	await settle();
	expect(words(tree)).not.toContain(UPDATED);
	other.elsewhere({ amount: ars(2000), categoryId: "groceries" });
	act(() => invalidateReads());
	await settle();
	expect(words(tree)).toContain(UPDATED);
	expect(other.written()).toHaveLength(0);
	await save(tree);
	expect(other.written()).toHaveLength(1);
	expect(other.written()[0]?.body).toMatchObject({
		title: "Team lunch",
		amount: "20.00",
		categoryId: "groceries",
	});
	act(() => tree.unmount());
});

it("a dry run that stands is asked once more after a pull, and does not ask in a circle", async () => {
	const other = server("expenses");
	const { tree } = await openEdit();
	const before = other.previewed().length;
	act(() => invalidateReads());
	for (let i = 0; i < 5; i++) await settle();
	expect(other.previewed()).toHaveLength(before + 1);
	act(() => tree.unmount());
});

it("a second change elsewhere is taken in too, and a clash seen once stays said", async () => {
	const other = server("expenses");
	const { tree } = await openEdit();
	await typeAmount(tree, "30");
	other.elsewhere({ amount: ars(2000) });
	await save(tree);
	other.elsewhere({ title: "Dinner" });
	await save(tree);
	expect(other.state.row).toMatchObject({ title: "Dinner", amount: ars(2000) });
	expect(words(tree)).toContain("ARS 20.00.");
	await save(tree);
	expect(other.state.row).toMatchObject({ title: "Dinner", amount: ars(3000) });
	act(() => tree.unmount());
});

it("offline when it has to be read again: nothing is written and what was typed stays", async () => {
	const other = server("expenses");
	const { tree, onDone } = await openEdit();
	type(tree, "Title", "Team lunch");
	await settle();
	other.elsewhere({ amount: ars(2000) });
	other.state.offline = true;
	await save(tree);
	expect(onDone).not.toHaveBeenCalled();
	expect(said(tree)).toBe("You're offline. Editing needs a connection.");
	other.state.offline = false;
	// The phone notices, and asks again.
	for (const reachable of [false, true]) {
		world.reachable = reachable;
		type(tree, "Title", "Team lunch");
		await settle();
	}
	await save(tree);
	expect(other.state.row).toMatchObject({
		title: "Team lunch",
		amount: ars(2000),
	});
	act(() => tree.unmount());
});

describe("an edit refused after its composer was closed", () => {
	const REFUSED = "Couldn't save this change. It may be locked.";
	it.each([
		["the server refuses it", () => problem(409, "locked"), false],
		[
			"the expense changed meanwhile",
			() => problem(409, "expense_changed"),
			true,
		],
	] as const)("is said over the page: %s", async (_name, error, moves) => {
		const other = server("expenses");
		const { tree } = await openEdit();
		type(tree, "Title", "Team lunch");
		await settle();
		other.state.loses = { error: error(), isStored: false };
		if (moves) other.elsewhere({ amount: ars(2000) });
		press(tree, "Save expense");
		act(() => tree.unmount());
		await settle();
		expect(world.toast.show.mock.calls).toEqual([[{ message: REFUSED }]]);
	});
});

describe("a delete from the open composer", () => {
	it("says why it did not go through above the button, and over the page once closed", async () => {
		server("expenses");
		const FAILED = "Couldn't delete this. Try again.";
		const refuse = async () => {
			throw problem(403, "forbidden");
		};
		Object.assign((world.api as unknown as { expenses: object }).expenses, {
			previewDelete: refuse,
		});
		const { tree } = await openEdit();
		press(tree, "Delete");
		await settle();
		expect(said(tree)).toBe(FAILED);
		expect(world.toast.show).not.toHaveBeenCalled();
		// Pressed again, it is not said of the new try before that one ends.
		press(tree, "Delete");
		expect(said(tree)).toBeNull();
		act(() => tree.unmount());
		await settle();
		expect(world.toast.show.mock.calls).toEqual([[{ message: FAILED }]]);
	});
});

describe("a save nobody can tell of", () => {
	const dropped = () => new TypeError("Network request failed");
	const UNSURE = "Couldn't tell if this was saved";
	type Server = ReturnType<typeof server>;
	const lose = async (
		tree: Tree,
		other: Server,
		{ error = dropped(), isStored = true, isOffline = false } = {},
	) => {
		other.state.loses = { error, isStored };
		other.state.offline = isOffline;
		await save(tree);
		other.state.loses = null;
	};
	/** The phone loses the network and finds it again. */
	const reconnect = async (tree: Tree, other: Server, title = "Lunch") => {
		other.state.offline = false;
		for (const reachable of [false, true]) {
			world.reachable = reachable;
			// Any render: the phone's network state is read in one.
			type(tree, "Title", title);
			await settle();
		}
	};
	const toasts = () => world.toast.show.mock.calls.map((c) => c[0]);

	it.each([
		["a dropped connection", dropped()],
		["a 502 page", Object.assign(new Error("Bad Gateway"), { status: 502 })],
		["a 503 page", Object.assign(new Error("Unavailable"), { status: 503 })],
	])(
		"after %s the expense is read: it is there, so the edit is saved",
		async (_name, error) => {
			const other = server("expenses");
			const { tree, onDone } = await openEdit();
			type(tree, "Title", "Team lunch");
			await settle();
			await lose(tree, other, { error });
			expect(onDone).toHaveBeenCalledTimes(1);
			expect(toasts()).toEqual([{ message: "Saved Team lunch" }]);
			expect(other.written()).toHaveLength(1);
			act(() => tree.unmount());
		},
	);

	/** Past the reads of a row that stays the old one. */
	const pastReads = async () => {
		for (const ms of [2_000, 5_000]) {
			await act(async () => {
				jest.advanceTimersByTime(ms);
			});
			await flush();
		}
		await settle();
	};

	it("an old row is no proof: it is read again, and a save that lands late is seen", async () => {
		const other = server("expenses");
		const { tree, onDone } = await openEdit();
		type(tree, "Title", "Team lunch");
		await settle();
		// The server is still at it, and says so.
		await lose(tree, other, {
			error: problem(409, "idempotency_in_progress"),
			isStored: false,
		});
		expect(words(tree)).toContain(UNSURE);
		expect(toasts()).toEqual([]);
		other.elsewhere({ title: "Team lunch" });
		await pastReads();
		expect(onDone).toHaveBeenCalledTimes(1);
		expect(toasts()).toEqual([{ message: "Saved Team lunch" }]);
		expect(other.written()).toHaveLength(1);
	});

	it("a read that hangs ends, and Save looks again", async () => {
		const other = server("expenses");
		const { tree, onDone } = await openEdit();
		type(tree, "Title", "Team lunch");
		await settle();
		const hangs = jest
			.spyOn(world.api?.expenses as never, "get" as never)
			.mockImplementation((() => new Promise(() => {})) as never);
		await lose(tree, other);
		expect(words(tree)).toContain(`${UNSURE}, checking now`);
		await act(async () => {
			jest.advanceTimersByTime(10_000);
		});
		await flush();
		expect(words(tree)).toContain(`${UNSURE}, and checking needs`);
		hangs.mockRestore();
		type(tree, "Title", "Team dinner");
		await save(tree);
		expect(words(tree)).toContain("Saving replaces");
		expect(onDone).not.toHaveBeenCalled();
		act(() => tree.unmount());
	});

	it("20 typed again after a lost 30 stays 20, and the 30 is named", async () => {
		const other = server("expenses");
		other.elsewhere({ amount: ars(2000) });
		const { tree } = await openEdit();
		await typeAmount(tree, "30");
		await lose(tree, other, { isOffline: true });
		await typeAmount(tree, "20");
		// Meanwhile another device files it elsewhere: that is taken in, unnamed.
		other.elsewhere({ categoryId: "groceries" });
		await reconnect(tree, other);
		expect(words(tree)).toContain(
			"Saving replaces what changed since you opened it: ARS 30.00.",
		);
		await save(tree);
		expect(other.state.row.amount).toEqual(ars(2000));
		expect(other.written().at(-1)?.body).toMatchObject({
			categoryId: "groceries",
		});
		act(() => tree.unmount());
	});

	it("20 typed again stays 20, and the 30 is named, also when the 30 lands after the last read", async () => {
		const other = server("expenses");
		other.elsewhere({ amount: ars(2000) });
		const { tree } = await openEdit();
		await typeAmount(tree, "30");
		await lose(tree, other, { isStored: false });
		await pastReads();
		await typeAmount(tree, "20");
		other.elsewhere({ amount: ars(3000) });
		type(tree, "Title", "Team lunch");
		await settle();
		expect(words(tree)).toContain(
			"Saving replaces what changed since you opened it: ARS 30.00.",
		);
		await save(tree);
		expect(other.state.row).toMatchObject({
			title: "Team lunch",
			amount: ars(2000),
		});
		act(() => tree.unmount());
	});

	it("after Undo changes the payer on the screen is the one Save sends", async () => {
		const other = server("shared-expenses");
		const { tree } = await openEdit(true);
		press(tree, "Paid by Lucía");
		await settle();
		await lose(tree, other, { isOffline: true });
		// It was stored: Lucía is the payer now.
		other.state.row = {
			...other.state.row,
			paidBy: person("lucia1", "Lucía"),
		};
		press(tree, "Undo changes");
		await reconnect(tree, other);
		expect(words(tree)).toContain("Saving replaces");
		await save(tree);
		expect(other.written().at(-1)?.body).toMatchObject({
			paidBy: { id: "me1" },
			splitWith: [expect.anything(), expect.anything()],
		});
		act(() => tree.unmount());
	});

	it("a save the server refused leaves no names: after Undo changes the other device's amount comes in", async () => {
		const other = server("expenses");
		const { tree } = await openEdit();
		await typeAmount(tree, "30");
		other.state.loses = { error: problem(400, "bad_request"), isStored: false };
		await save(tree);
		other.state.loses = null;
		press(tree, "Undo changes");
		other.elsewhere({ amount: ars(2500) });
		act(() => invalidateReads());
		type(tree, "Title", "Team lunch");
		await settle();
		expect(words(tree)).not.toContain("Saving replaces");
		await save(tree);
		expect(other.state.row).toMatchObject({
			title: "Team lunch",
			amount: ars(2500),
		});
		act(() => tree.unmount());
	});

	it("a value from before the first lost save, typed back before the second, stays too", async () => {
		const other = server("expenses");
		other.elsewhere({ amount: ars(2000) });
		const { tree } = await openEdit();
		await typeAmount(tree, "30");
		await lose(tree, other, { isStored: false });
		await pastReads();
		await typeAmount(tree, "20");
		type(tree, "Title", "Lunch");
		type(tree, "Title", "Team lunch");
		await settle();
		// The first one lands after all, before the second is sent.
		other.elsewhere({ amount: ars(3000) });
		await lose(tree, other, { isOffline: true, isStored: false });
		await reconnect(tree, other, "Team lunch");
		expect(words(tree)).toContain("ARS 30.00");
		await save(tree);
		expect(other.state.row).toMatchObject({
			title: "Team lunch",
			amount: ars(2000),
		});
		act(() => tree.unmount());
	});

	it("a row that stays old: only after the last read it is called failed, and the next save writes once", async () => {
		const other = server("expenses");
		const { tree, onDone } = await openEdit();
		type(tree, "Title", "Team lunch");
		await settle();
		await lose(tree, other, { isStored: false });
		expect(words(tree)).toContain(UNSURE);
		expect(toasts()).toEqual([]);
		await pastReads();
		expect(toasts()).toEqual([]);
		expect(said(tree)).toBe("Couldn't save. Try again.");
		expect(onDone).not.toHaveBeenCalled();
		expect(words(tree)).not.toContain(UNSURE);
		expect(words(tree)).not.toContain("changed since");
		await save(tree);
		expect(onDone).toHaveBeenCalledTimes(1);
		expect(other.state.row.title).toBe("Team lunch");
	});

	it("30 is saved unheard and 40 typed: nothing is sent before the 30 was read, and it is named", async () => {
		const other = server("expenses");
		const { tree, onDone } = await openEdit();
		await typeAmount(tree, "30");
		await lose(tree, other, { isOffline: true });
		expect(words(tree)).toContain(`${UNSURE}, and checking needs a connection`);
		const asked = other.previewed().length;
		await typeAmount(tree, "40");
		// Still out of reach: Save only looks again.
		await save(tree);
		expect(other.written()).toHaveLength(1);
		expect(other.previewed()).toHaveLength(asked);
		await reconnect(tree, other);
		expect(words(tree)).not.toContain(UNSURE);
		expect(words(tree)).toContain(
			"Saving replaces what changed since you opened it: ARS 30.00.",
		);
		expect(other.previewed().at(-1)?.body).toMatchObject({ amount: "40.00" });
		expect(other.state.row.amount).toEqual(ars(3000));
		expect(onDone).not.toHaveBeenCalled();
		await save(tree);
		expect(onDone).toHaveBeenCalledTimes(1);
		expect(other.state.row.amount).toEqual(ars(4000));
		act(() => tree.unmount());
	});

	it("the very same save may go again while the row is out of reach, and ends with its Undo", async () => {
		const other = server("expenses");
		const { tree, onDone } = await openEdit();
		type(tree, "Title", "Team lunch");
		await settle();
		await lose(tree, other, { isOffline: true });
		expect(onDone).not.toHaveBeenCalled();
		await save(tree);
		const [first, again] = other.written();
		expect(again).toEqual(first);
		expect(onDone).toHaveBeenCalledTimes(1);
		const { undo } = toasts().at(-1) ?? {};
		const taken = jest.spyOn(world.api?.expenses as never, "undo" as never);
		await act(async () => undo.onUndo());
		expect(taken).toHaveBeenCalledWith({ token: "undo-1" }, expect.anything());
	});

	it("a replay that is turned away says nothing of the save before it", async () => {
		const other = server("expenses");
		const { tree } = await openEdit();
		type(tree, "Title", "Team lunch");
		await settle();
		await lose(tree, other, { isOffline: true });
		const asked = other.previewed().length;
		jest
			.spyOn(world.api?.expenses as never, "update" as never)
			.mockRejectedValueOnce(problem(503, "busy") as never);
		await save(tree);
		expect(words(tree)).toContain(UNSURE);
		// No word that it failed, and no dry run the save itself would refuse.
		expect(toasts()).toEqual([]);
		expect(other.previewed()).toHaveLength(asked);
		act(() => tree.unmount());
	});

	it("two saves lost one after the other end on what is there", async () => {
		const other = server("expenses");
		const { tree, onDone } = await openEdit();
		await typeAmount(tree, "30");
		await lose(tree, other, { isStored: false });
		await pastReads();
		type(tree, "Title", "Team lunch");
		await settle();
		await lose(tree, other);
		expect(onDone).toHaveBeenCalledTimes(1);
		expect(other.state.row).toMatchObject({
			title: "Team lunch",
			amount: ars(3000),
		});
	});

	it("closed before the row was read: nothing more happens to it", async () => {
		const other = server("expenses");
		const { tree, onDone } = await openEdit();
		type(tree, "Title", "Team lunch");
		await settle();
		let answer: (row: unknown) => void = () => undefined;
		jest
			.spyOn(world.api?.expenses as never, "get" as never)
			.mockImplementation((() => new Promise((r) => (answer = r))) as never);
		await lose(tree, other);
		expect(words(tree)).toContain(`${UNSURE}, checking now`);
		act(() => tree.unmount());
		await act(async () => answer(other.state.row));
		expect(onDone).not.toHaveBeenCalled();
		expect(toasts()).toEqual([]);
	});
});

it("before anything was changed, a newer expense is simply the expense", async () => {
	const other = server("expenses");
	const { tree } = await openEdit();
	other.elsewhere({ amount: ars(2000) });
	act(() => invalidateReads());
	await settle();
	expect(words(tree)).toContain("20");
	expect(words(tree)).not.toContain("changed since");
	act(() => tree.unmount());
});

it("a split that could not be kept hides no other value Save would replace, and is not said again", async () => {
	const other = server("shared-expenses");
	const { tree } = await openEdit(true);
	press(tree, "Paid by Lucía");
	await typeAmount(tree, "30");
	other.elsewhere({
		amount: ars(2000),
		splits: [share("me1", "Sofía", 1000), share("ana1", "Ana", 1000)],
	});
	await save(tree);
	const dropped =
		"Your split doesn't fit the saved expense, so it wasn't kept.";
	const replaced =
		"Saving replaces what changed since you opened it: ARS 20.00.";
	expect(words(tree)).toContain(dropped);
	expect(words(tree)).toContain(replaced);
	other.elsewhere({ title: "Dinner" });
	await save(tree);
	expect(words(tree)).not.toContain(dropped);
	expect(words(tree)).toContain(replaced);
	act(() => tree.unmount());
});
