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

/** One saved expense, `mine` or `split`, and what was asked of it. */
function server(kind: "expenses" | "shared-expenses") {
	const seen: { route: string; body: Body }[] = [];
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
	};
	const refuse = (body: Body) => {
		if (
			body.expectedUpdatedAt &&
			body.expectedUpdatedAt !== state.row.updatedAt
		)
			throw Object.assign(new Error("stale"), {
				status: 409,
				code: "expense_changed",
			});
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
		update: async (body: Body) => {
			seen.push({ route: "update", body });
			refuse(body);
			state.row = {
				...state.row,
				title: body.title ?? body.description,
				amount: ars(Math.round(Number(body.amount) * 100)),
				updatedAt: stamp(),
			};
			return { undo: "undo-1" };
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
const UPDATED = "This expense changed elsewhere, so its details were updated.";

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
			"Saving replaces what changed elsewhere: ARS 20.00.",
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
	expect(world.toast.show).toHaveBeenLastCalledWith({
		message: "You're offline. Editing needs a connection.",
	});
	other.state.offline = false;
	await save(tree);
	await save(tree);
	expect(other.state.row).toMatchObject({
		title: "Team lunch",
		amount: ars(2000),
	});
	act(() => tree.unmount());
});
