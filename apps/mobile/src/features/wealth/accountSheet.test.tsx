import type { RetrospendClient } from "@retrospend/api-client";
import {
	disabled,
	press,
	session,
	type Tree,
	toast,
	typeInto,
	wait,
} from "../budget/harness";
import { AccountSheet } from "./AccountSheet";
import type { Account } from "./source";

// Edit account writes a balance checkpoint from its form, so the form must
// start from a fresh read of the account, not from the list the screen cached.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

jest.mock("@/auth/session", () => ({
	useSession: () => ({
		api: require("../budget/harness").session.api,
		local: mockLocal,
	}),
}));
const mockLocal = { cache: { read: async () => null, write: async () => {} } };
jest.mock("@/data/ids", () => require("../budget/harness").idsMock);
jest.mock("@/ui/Toast", () => require("../budget/harness").toastMock);
jest.mock("@/ui/Button", () => require("../budget/harness").buttonMock);
jest.mock("@/ui/Sheet", () => require("../budget/harness").sheetMock);
jest.mock("@/ui/SwitchRow", () => require("../budget/harness").switchMock);
jest.mock("@/lib/intl", () => ({ useFormatLocale: () => "en-US" }));
jest.mock("use-intl", () => require("../budget/harness").intlMock);
jest.mock("@/ui/TextField", () => {
	const { Pressable } = require("react-native");
	return {
		FieldLabel: () => null,
		TextField: ({ label, onChangeText }: Record<string, unknown>) => (
			<Pressable
				accessibilityLabel={label as string}
				onChangeText={onChangeText}
			/>
		),
	};
});
jest.mock("@/ui/Picker", () => ({
	Picker: () => null,
	WheelField: () => null,
}));
jest.mock("@/ui/CurrencyPicker", () => ({ CurrencyPicker: () => null }));
jest.mock("@/features/entry/currencyChoices", () => ({
	useCurrencyChoices: (home: string) => ({
		currencies: [home],
		yours: [home],
		recent: [],
	}),
}));

const ars = (minor: number) => ({ minor, currency: "ARS" });
const base = {
	id: "acct-galicia",
	name: "Galicia",
	type: "CHECKING",
	currency: "ARS",
	value: null,
	inBudget: true,
	isLiquid: true,
	rateType: null,
	closedAt: null,
	interestRate: null,
	minimumPayment: null,
	dueDay: null,
	updatedAt: "2026-10-01T00:00:00.000Z",
};
// What the screen cached, and what the server holds now.
const cached = { ...base, balance: ars(10_000) } as unknown as Account;
const current = { ...base, balance: ars(25_000) };

function fakeApi(read: () => Promise<unknown>) {
	const calls: { route: string; input: unknown }[] = [];
	const preview = {
		changes: [],
		unchanged: [],
		unavailable: [],
		detail: { kind: "account.update", result: {} },
	};
	const api = {
		accounts: {
			get: async (input: unknown) => {
				calls.push({ route: "get", input });
				return read();
			},
			previewUpdate: async (input: unknown) => {
				calls.push({ route: "preview", input });
				return preview;
			},
			update: async (input: unknown) => {
				calls.push({ route: "write", input });
				return { result: {}, undo: "undo-1" };
			},
		},
	} as unknown as RetrospendClient;
	return { api, calls };
}

async function open() {
	let tree!: Tree;
	await act(async () => {
		tree = create(
			<AccountSheet
				account={cached}
				catalog={[{ code: "ARS", rateTypes: [] }] as never}
				home="ARS"
				onClose={jest.fn()}
				onDone={jest.fn()}
				visible
			/>,
		);
	});
	return tree;
}

describe("Edit account", () => {
	it("keeps Save off until the fresh read is in, then writes the fresh balance", async () => {
		let answer: (value: unknown) => void = () => undefined;
		const { api, calls } = fakeApi(
			() => new Promise((resolve) => (answer = resolve)),
		);
		session.api = api;
		const tree = await open();
		await wait(400);
		expect(calls.map((c) => c.route)).toEqual(["get"]);
		expect(calls[0]?.input).toEqual({ id: "acct-galicia" });
		expect(disabled(tree, "Save")).toBe(true);

		await act(async () => {
			answer(current);
		});
		await wait(400);
		typeInto(tree, "Name", "Galicia main");
		await wait(400);
		const previews = calls.filter((c) => c.route === "preview");
		expect(previews.at(-1)?.input).toMatchObject({
			name: "Galicia main",
			balance: "250.00",
		});
		expect(disabled(tree, "Save")).toBe(false);

		press(tree, "Save");
		await wait(50);
		expect(calls.find((c) => c.route === "write")?.input).toMatchObject({
			balance: "250.00",
		});
		act(() => tree.unmount());
	});

	it("never saves when the read fails", async () => {
		const { api, calls } = fakeApi(() => Promise.reject(new Error("offline")));
		session.api = api;
		const tree = await open();
		await wait(400);
		expect(disabled(tree, "Save")).toBe(true);
		expect(calls.some((c) => c.route === "preview")).toBe(false);
		act(() => tree.unmount());
	});
});

/**
 * A server that refuses a stale version or balance, as the real one does. Its
 * version moves for a setting, never for a balance or a name. `isOld`: before
 * contract 1.24.0 it wants every field.
 */
function guarded(start: Record<string, unknown>, isOld = false) {
	const state = {
		now: { ...start, version: 4 } as Record<string, unknown>,
		/** Every digit, where the phone is shown two. */
		stored: "250.00",
		/** A write is stored, and its answer is lost. */
		isDeaf: false,
	};
	const written: Record<string, unknown>[] = [];
	const answers = new Map<string, object>();
	const check = (body: Record<string, unknown>) => {
		if (isOld && (body.name === undefined || body.balance === undefined))
			throw Object.assign(new Error("fields"), { status: 400 });
		if (
			(body.expectedVersion ?? state.now.version) !== state.now.version ||
			(body.expectedBalance !== undefined &&
				Number(body.expectedBalance) !== Number(state.stored))
		)
			throw Object.assign(new Error("stale"), {
				status: 409,
				code: "account_changed",
			});
	};
	const get = jest.fn(async () => state.now);
	const preview = jest.fn(async (body: Record<string, unknown>) => {
		check(body);
		return {
			changes: [],
			unchanged: [],
			unavailable: [],
			detail: { kind: "account.update", result: {} },
		};
	});
	const undo = jest.fn(async () => ({}));
	session.api = {
		platform: {
			serverInfo: async () => ({ features: { accountEdits: !isOld } }),
		},
		accounts: {
			get,
			undo,
			previewUpdate: preview,
			update: async (
				body: Record<string, unknown>,
				{ context }: { context: { idempotencyKey: string } },
			) => {
				const before = answers.get(context.idempotencyKey);
				if (before) return before;
				check(body);
				written.push(body);
				const { name, isLiquid } = body;
				state.now = {
					...state.now,
					...(name !== undefined && { name }),
					isLiquid,
					version:
						(state.now.version as number) +
						(isLiquid === state.now.isLiquid ? 0 : 1),
				};
				const answer = { result: {}, undo: `undo-${written.length}` };
				answers.set(context.idempotencyKey, answer);
				if (state.isDeaf) throw new TypeError("Network request failed");
				return answer;
			},
		},
	};
	return { state, written, get, preview, undo };
}
const said = (tree: Tree) =>
	tree.root
		.findAll((n) => n.type === "Text")
		.flatMap((n) => n.props.children)
		.join(" ");
async function edit(tree: Tree) {
	await wait(400);
	press(tree, "Liquid");
	await wait(400);
}
/** A press, its answer, the read after it and the next dry run. */
async function save(tree: Tree) {
	press(tree, "Save");
	await wait(400);
	await wait(400);
}

describe("an account that changes elsewhere while it is edited", () => {
	it("a setting is saved without the balance and the name, so a transfer and a rename made elsewhere stay", async () => {
		const other = guarded(current);
		other.state.stored = "250.00400000";
		const tree = await open();
		await edit(tree);
		// ARS 250.004 when it was opened. A transfer of 70 and a new name since:
		// the version moves for neither.
		other.state.stored = "180.00400000";
		other.state.now = {
			...other.state.now,
			balance: ars(18_000),
			name: "Galicia pesos",
		};
		await save(tree);
		expect(other.written).toHaveLength(1);
		expect(other.written[0]).toMatchObject({
			isLiquid: false,
			expectedVersion: 4,
		});
		for (const field of ["balance", "name", "expectedBalance"])
			expect(other.written[0]).not.toHaveProperty(field);
		expect(other.state.now.name).toBe("Galicia pesos");
	});

	it("a name that was typed is sent, alone of the two", async () => {
		const other = guarded(current);
		const tree = await open();
		await wait(400);
		typeInto(tree, "Name", "Galicia main");
		await wait(400);
		await save(tree);
		expect(other.written).toMatchObject([{ name: "Galicia main" }]);
		expect(other.written[0]).not.toHaveProperty("balance");
	});

	it("a setting both changed is named before anything is written", async () => {
		const other = guarded({ ...current, dueDay: null });
		const tree = await open();
		await wait(400);
		typeInto(tree, "Name", "Galicia main");
		press(tree, "Liquid");
		await wait(400);
		other.state.now = { ...other.state.now, name: "Galicia pesos", version: 5 };
		await save(tree);
		expect(other.written).toEqual([]);
		expect(said(tree)).toContain(
			"Saving replaces what changed elsewhere: Galicia pesos.",
		);
		await save(tree);
		expect(other.written).toMatchObject([
			{ name: "Galicia main", isLiquid: false, expectedVersion: 5 },
		]);
	});

	it("an older server gets every field with the balance it was read with, and a finer one it stores is refused, never rounded away", async () => {
		const other = guarded(current, true);
		const tree = await open();
		await edit(tree);
		await save(tree);
		expect(other.written).toMatchObject([
			{ name: "Galicia", balance: "250.00", expectedBalance: "250.00" },
		]);

		act(() => tree.unmount());
		const finer = guarded(current, true);
		finer.state.stored = "250.00400000";
		const second = await open();
		await edit(second);
		for (let i = 0; i < 4; i++) await wait(400);
		expect(disabled(second, "Save")).toBe(true);
		expect(finer.written).toEqual([]);
		// Read again once, not in a circle, and nobody is said to have changed it.
		expect(finer.get).toHaveBeenCalledTimes(2);
		expect(said(second)).not.toContain("changed elsewhere");
	});

	it("a save whose answer is lost is sent again as it was, also after more was typed", async () => {
		const other = guarded(current);
		const tree = await open();
		await edit(tree);
		other.state.isDeaf = true;
		await save(tree);
		other.state.isDeaf = false;
		const asked = other.preview.mock.calls.length;
		typeInto(tree, "Name", "Galicia main");
		await wait(400);
		expect(other.preview).toHaveBeenCalledTimes(asked);
		await save(tree);
		// The first one, with its Undo.
		expect(other.written).toHaveLength(1);
		const { undo } = toast.show.mock.calls.at(-1)?.[0] ?? {};
		await undo.onUndo();
		expect(other.undo).toHaveBeenCalledWith(
			{ token: "undo-1" },
			expect.anything(),
		);
		expect(said(tree)).not.toContain("changed elsewhere");
		await save(tree);
		expect(other.written.slice(1)).toMatchObject([
			{ name: "Galicia main", isLiquid: false, expectedVersion: 5 },
		]);
	});
});
