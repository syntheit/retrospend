import type { RetrospendClient } from "@retrospend/api-client";
import { Platform } from "react-native";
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
const net = { online: true };
jest.mock("expo-network", () => ({
	useNetworkState: () => ({ isInternetReachable: mockNet().online }),
}));
const mockNet = () => net;
jest.mock("@/features/entry/currencyChoices", () => ({
	useCurrencyChoices: (home: string) => ({
		currencies: [home],
		yours: [home],
		recent: [],
	}),
}));

interface Node {
	type: unknown;
	props: { style?: { flexDirection?: string } };
	findAll(match: (node: Node) => boolean): Node[];
}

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

async function open(account: Account | null = cached, onClose = jest.fn()) {
	let tree!: Tree;
	await act(async () => {
		tree = create(
			<AccountSheet
				account={account}
				catalog={
					[
						{ code: "ARS", rateTypes: [] },
						{ code: "USD", rateTypes: ["official"] },
					] as never
				}
				home="ARS"
				onClose={onClose}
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

	it.each([
		["android", false],
		["ios", true],
	] as const)(
		"on %s, Type beside Currency: %s (the Material dropdown is wider than half a phone)",
		async (os, isBeside) => {
			const was = Platform.OS;
			Platform.OS = os;
			session.api = fakeApi(async () => current).api;
			const tree = await open();
			Platform.OS = was;
			const has = (node: Node, name: string) =>
				node.findAll((n) => (n.type as { name?: string }).name === name)
					.length > 0;
			const rows = (tree as unknown as { root: Node }).root.findAll(
				(n) =>
					n.props.style?.flexDirection === "row" &&
					has(n, "Picker") &&
					has(n, "FixedCurrency"),
			);
			expect(rows.length > 0).toBe(isBeside);
			act(() => tree.unmount());
		},
	);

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
 * contract 1.25.0 it wants every field.
 */
function guarded(start: Record<string, unknown>, isOld = false) {
	const state = {
		now: { ...start, version: 4 } as Record<string, unknown>,
		/** Every digit, where the phone is shown two. */
		stored: "250.00",
		/** A write is stored, and its answer is lost. */
		isDeaf: false,
		loss: new TypeError("Network request failed") as Error,
		/** Nothing can be read. */
		isOffline: false,
	};
	const problem = (status: number, code: string) =>
		Object.assign(new Error(code), { status, code, data: { status, code } });
	const written: Record<string, unknown>[] = [];
	const created: Record<string, unknown>[] = [];
	const answers = new Map<string, object>();
	const check = (body: Record<string, unknown>) => {
		if (isOld && (body.name === undefined || body.balance === undefined))
			throw problem(400, "bad_request");
		if (
			(body.expectedVersion ?? state.now.version) !== state.now.version ||
			(body.expectedBalance !== undefined &&
				Number(body.expectedBalance) !== Number(state.stored))
		)
			throw problem(409, "account_changed");
	};
	const get = jest.fn(async (_: { id: string }) => {
		if (state.isOffline) throw new TypeError("Network request failed");
		if (state.now.id === undefined) throw problem(404, "not_found");
		return state.now;
	});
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
			previewCreate: jest.fn(async () => ({
				changes: [],
				unchanged: [],
				unavailable: [],
			})),
			create: async (body: Record<string, unknown>) => {
				created.push(body);
				const minor = Math.round(Number(body.balance) * 100);
				state.now = {
					...base,
					...body,
					balance: { minor, currency: body.currency },
					version: 0,
				};
				state.stored = String(body.balance);
				if (state.isDeaf) throw new TypeError("Network request failed");
				return { result: {}, undo: "undo-add" };
			},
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
				if (state.isDeaf) throw state.loss;
				return answer;
			},
		},
	};
	return { state, written, created, get, preview, undo };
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
			"Saving replaces what changed since you opened it: Galicia pesos.",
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
		await wait(400);
		const asked = finer.get.mock.calls.length;
		for (let i = 0; i < 4; i++) await wait(400);
		expect(disabled(second, "Save")).toBe(true);
		expect(finer.written).toEqual([]);
		// Not read in a circle, and nobody is said to have changed it.
		expect(finer.get).toHaveBeenCalledTimes(asked);
		expect(said(second)).not.toContain("changed since");
	});

	it("a minimum payment typed in pesos never lands in dollars", async () => {
		const card = {
			...current,
			type: "LIABILITY_CREDIT_CARD",
			minimumPayment: ars(1000),
			isLiquid: false,
		};
		const other = guarded(card);
		const tree = await open({ ...cached, type: card.type } as Account);
		await wait(400);
		for (const key of ["Delete", "Delete", "5"]) press(tree, key);
		await wait(400);
		// Corrected elsewhere: it is a dollar card of 3, with a minimum of 1.
		other.state.stored = "3.00";
		other.state.now = {
			...other.state.now,
			balance: { minor: 300, currency: "USD" },
			currency: "USD",
			minimumPayment: { minor: 100, currency: "USD" },
			version: 5,
		};
		await save(tree);
		expect(other.written).toEqual([]);
		expect(said(tree)).toMatch(/Minimum payment and USD\s3\.00\./);
		await save(tree);
		expect(other.written[0]).toMatchObject({
			currency: "ARS",
			balance: "250.00",
			expectedBalance: "3.00",
			minimumPayment: "5.00",
		});
	});
	it("an account read again for a sheet that was closed is not put under the next one", async () => {
		const other = guarded(current);
		const sheet = (account: Account, visible = true) => (
			<AccountSheet
				account={account}
				catalog={[{ code: "ARS", rateTypes: [] }] as never}
				home="ARS"
				onClose={jest.fn()}
				onDone={jest.fn()}
				visible={visible}
			/>
		);
		let tree!: Tree & { update: (node: unknown) => void };
		await act(async () => {
			tree = create(sheet(cached));
		});
		await wait(400);
		// Another device changes it; the read that brings that hangs.
		other.state.now = { ...other.state.now, version: 5 };
		let answer: (row: Record<string, unknown>) => void = () => undefined;
		const late = other.state.now;
		other.get.mockImplementationOnce(
			() =>
				new Promise((done) => {
					answer = done;
				}),
		);
		press(tree, "Liquid");
		await wait(400);
		await act(async () => tree.update(sheet(cached, false)));
		const bank = { ...cached, id: "acct-bank", balance: ars(700) } as Account;
		other.state.now = { ...bank, version: 1 } as never;
		await act(async () => tree.update(sheet(bank)));
		await wait(400);
		await act(async () => answer(late));
		expect(said(tree)).toMatch(/ARS\s7 now/);
		expect(said(tree)).not.toMatch(/ARS\s250/);
		act(() => tree.unmount());
	});
});

describe("a save nobody can tell of", () => {
	const UNSURE = "Couldn't tell if this was saved";
	beforeEach(() => toast.show.mockClear());
	const messages = () => toast.show.mock.calls.map((c) => c[0]);
	const add = async (tree: Tree) => {
		press(tree, "Add account");
		await wait(400);
		await wait(400);
	};
	const fill = async (tree: Tree) => {
		await wait(400);
		typeInto(tree, "Name", "Cash");
		for (const key of ["5", "0", "0"]) press(tree, key);
		await wait(400);
	};

	it("an edit that is there is saved: it closes without an Undo", async () => {
		const other = guarded(current);
		const onClose = jest.fn();
		const tree = await open(cached, onClose);
		await edit(tree);
		other.state.isDeaf = true;
		await save(tree);
		expect(other.written).toHaveLength(1);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(messages()).toEqual([expect.objectContaining({ undo: undefined })]);
	});

	it("a gateway's 502 says nothing either, and neither does a replay turned away as busy", async () => {
		const other = guarded(current);
		const onClose = jest.fn();
		const tree = await open(cached, onClose);
		await edit(tree);
		Object.assign(other.state, {
			isDeaf: true,
			isOffline: true,
			loss: Object.assign(new Error("Bad Gateway"), { status: 502 }),
		});
		await save(tree);
		expect(said(tree)).toContain(UNSURE);
		const { accounts } = session.api as { accounts: { update: unknown } };
		const store = accounts.update;
		accounts.update = async () => {
			throw Object.assign(new Error("busy"), {
				status: 503,
				code: "busy",
				data: { status: 503, code: "busy" },
			});
		};
		await save(tree);
		expect(said(tree)).toContain(UNSURE);
		expect(said(tree)).not.toContain("busy");
		// The very same one once more: its answer, with the Undo.
		accounts.update = store;
		other.state.isDeaf = false;
		await save(tree);
		expect(other.written).toHaveLength(1);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(messages().at(-1)?.undo).toBeDefined();
	});

	it("a transfer made meanwhile is no part of an edit: the saved one is known, and the balance is never sent", async () => {
		const other = guarded(current);
		const onClose = jest.fn();
		const tree = await open(cached, onClose);
		await edit(tree);
		Object.assign(other.state, { isDeaf: true, isOffline: true });
		await save(tree);
		// 250 when it was opened; 70 went to another account.
		other.state.stored = "180.00";
		other.state.now = { ...other.state.now, balance: ars(18_000) };
		Object.assign(other.state, { isDeaf: false, isOffline: false });
		// Something else on the screen, so that Save only looks.
		typeInto(tree, "Name", "Galicia main");
		await wait(400);
		await save(tree);
		expect(said(tree)).toMatch(/ARS\s180 now/);
		await save(tree);
		expect(other.written[1]).toMatchObject({ name: "Galicia main" });
		expect(other.written[1]).not.toHaveProperty("balance");
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("a name typed back after a lost save stays and is named; a setting only another device changed is taken in", async () => {
		const other = guarded({ ...current, isLiquid: false });
		const tree = await open();
		await wait(400);
		typeInto(tree, "Name", "Galicia main");
		await wait(400);
		Object.assign(other.state, { isDeaf: true, isOffline: true });
		await save(tree);
		typeInto(tree, "Name", "Galicia");
		await wait(400);
		// Stored, and then the other device switches Liquid on.
		other.state.now = { ...other.state.now, isLiquid: true, version: 5 };
		Object.assign(other.state, { isDeaf: false, isOffline: false });
		await save(tree);
		expect(said(tree)).toContain(
			"Saving replaces what changed since you opened it: Galicia main.",
		);
		await save(tree);
		expect(other.written[1]).toMatchObject({
			name: "Galicia",
			isLiquid: true,
			expectedVersion: 5,
		});
	});

	it("nothing else is sent until the account was read, and what was typed since is still open", async () => {
		const other = guarded(current);
		const onClose = jest.fn();
		const tree = await open(cached, onClose);
		await edit(tree);
		Object.assign(other.state, { isDeaf: true, isOffline: true });
		await save(tree);
		expect(said(tree)).toContain(UNSURE);
		const asked = other.preview.mock.calls.length;
		typeInto(tree, "Name", "Galicia main");
		await wait(400);
		await save(tree);
		expect(other.written).toHaveLength(1);
		expect(other.preview).toHaveBeenCalledTimes(asked);
		Object.assign(other.state, { isDeaf: false, isOffline: false });
		await save(tree);
		expect(said(tree)).not.toContain(UNSURE);
		expect(onClose).not.toHaveBeenCalled();
		await save(tree);
		expect(other.written.slice(1)).toMatchObject([
			{ name: "Galicia main", isLiquid: false, expectedVersion: 5 },
		]);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("500 is added unheard and corrected to 5000: the 5000 is an edit of that very account", async () => {
		const other = guarded({ id: undefined });
		const onClose = jest.fn();
		const tree = await open(null, onClose);
		await fill(tree);
		Object.assign(other.state, { isDeaf: true, isOffline: true });
		await add(tree);
		press(tree, "0");
		await wait(400);
		await add(tree);
		expect(other.created).toHaveLength(1);
		Object.assign(other.state, { isDeaf: false, isOffline: false });
		await add(tree);
		expect(said(tree)).toContain(
			"Saving replaces what changed since you opened it",
		);
		expect(other.written).toEqual([]);
		await save(tree);
		expect(other.created).toHaveLength(1);
		expect(other.written).toMatchObject([
			{
				id: other.created[0]?.id,
				balance: "5000.00",
				expectedBalance: "500.00",
				expectedVersion: 0,
			},
		]);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("a minimum typed back stays and is named when the lost save lands after the last read", async () => {
		const card = {
			...current,
			type: "LIABILITY_CREDIT_CARD",
			minimumPayment: ars(1000),
			isLiquid: false,
		};
		const other = guarded(card);
		const tree = await open({ ...cached, type: card.type } as Account);
		await wait(400);
		const minimum = async (...keys: string[]) => {
			for (const key of ["Delete", "Delete", ...keys]) press(tree, key);
			await wait(400);
		};
		await minimum("3", "0");
		const { accounts } = session.api as { accounts: { update: unknown } };
		const store = accounts.update;
		accounts.update = async () => {
			throw new TypeError("Network request failed");
		};
		await save(tree);
		await wait(7_200);
		expect(said(tree)).toContain("Couldn't save");
		accounts.update = store;
		await minimum("1", "0");
		// The 30 lands now, and the next save is refused because of it.
		other.state.now = {
			...other.state.now,
			minimumPayment: ars(3000),
			version: 5,
		};
		await save(tree);
		expect(other.written).toEqual([]);
		expect(said(tree)).toContain(
			"Saving replaces what changed since you opened it: Minimum payment.",
		);
		await save(tree);
		expect(other.written).toMatchObject([
			{ minimumPayment: "10.00", expectedVersion: 5 },
		]);
	}, 20_000);

	it("a save the server refused leaves no names: a setting put back follows the other device", async () => {
		const other = guarded({ ...current, isLiquid: false });
		const tree = await open();
		await edit(tree);
		const { accounts } = session.api as { accounts: { update: unknown } };
		const store = accounts.update;
		accounts.update = async () => {
			throw Object.assign(new Error("bad_request"), {
				status: 400,
				code: "bad_request",
				data: { status: 400, code: "bad_request" },
			});
		};
		await save(tree);
		accounts.update = store;
		press(tree, "Liquid");
		typeInto(tree, "Name", "Galicia main");
		await wait(400);
		other.state.now = { ...other.state.now, isLiquid: true, version: 5 };
		await save(tree);
		expect(said(tree)).not.toContain("Liquid");
		await save(tree);
		expect(other.written).toMatchObject([
			{ name: "Galicia main", isLiquid: true, expectedVersion: 5 },
		]);
	});

	it("a found add starts over: its typed name is not a change of the account that was found", async () => {
		const other = guarded({ id: undefined });
		const onClose = jest.fn();
		const tree = await open(null, onClose);
		await fill(tree);
		Object.assign(other.state, { isDeaf: true, isOffline: true });
		await add(tree);
		press(tree, "0");
		await wait(400);
		Object.assign(other.state, { isDeaf: false, isOffline: false });
		await add(tree);
		// The 5000 is saved unheard, and another device gives a new name.
		Object.assign(other.state, { isDeaf: true, isOffline: true });
		await save(tree);
		other.state.now = {
			...other.state.now,
			name: "Wallet",
			balance: ars(500_000),
		};
		Object.assign(other.state, { isDeaf: false, isOffline: false });
		net.online = false;
		press(tree, "Liquid");
		await wait(50);
		net.online = true;
		press(tree, "Liquid");
		await wait(400);
		expect(said(tree)).not.toContain("Cash");
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(other.written).toHaveLength(1);
	});

	it("a new card that is there is saved, though its Liquid was on before the type was picked", async () => {
		const { savedState } = jest.requireActual(
			"@retrospend/domain/save-outcome",
		);
		const { ACCOUNT } = jest.requireActual("./movedAccount");
		const { emptyForm } = jest.requireActual("./accountBody");
		const blank = emptyForm("ARS");
		const typed = {
			type: "LIABILITY_CREDIT_CARD",
			name: "Card",
			minor: 50_000,
		};
		const row = { ...blank, ...typed, liquid: false, apr: "24.5" };
		const kind = savedState(
			ACCOUNT,
			{ opened: blank, mine: { ...blank, ...typed, apr: "24.50" }, now: row },
			["liquid"],
			false,
		);
		expect(kind).toBe("saved");
	});

	it("an add that is not there was not saved, and goes out once more with what is typed now", async () => {
		const other = guarded({ id: undefined });
		const { create: store } = (
			session.api as { accounts: { create: (b: object) => unknown } }
		).accounts;
		const accounts = (session.api as { accounts: { create: unknown } })
			.accounts;
		accounts.create = async () => {
			throw Object.assign(new Error("Bad Gateway"), { status: 502 });
		};
		const tree = await open(null);
		await fill(tree);
		await add(tree);
		expect(said(tree)).toContain(UNSURE);
		expect(said(tree)).not.toContain("Couldn't save");
		await wait(7_200);
		expect(said(tree)).not.toContain(UNSURE);
		expect(said(tree)).toContain("Couldn't save");
		accounts.create = store;
		press(tree, "0");
		await wait(400);
		await add(tree);
		expect(other.created).toMatchObject([{ balance: "5000.00" }]);
	}, 20_000);
});
