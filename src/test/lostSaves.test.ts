// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MoveSheet } from "~/features/budget/sheets/move-sheet";
import { GuestAddSheet } from "~/features/project/shared/guest-add-sheet";
import { SettleSheet } from "~/features/settle/settle-sheet";
import { UpdateBalanceSheet } from "~/features/wealth/sheets/update-balance-sheet";
import { useAccountActions } from "~/features/wealth/use-account-actions";
import { useNewRow } from "~/lib/use-new-row";

// A save on the web that gets no answer, with 5000 typed over the 500 that was
// sent: what each sheet sends then, and what it says. ARS.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const m = vi.hoisted(() => ({
	/** What a mutation does with its input, by name. */
	write: (async () => ({})) as (name: string, input: never) => Promise<unknown>,
	/** What a fetch of a row answers. */
	read: (async () => null) as () => Promise<unknown>,
	submit: (async () => undefined) as () => Promise<unknown>,
	type: (_text: string) => {},
	title: (_text: string) => {},
	toasts: [] as string[],
	/** How often everything on the page was read again. */
	rereads: 0,
	settle: {} as Record<string, unknown>,
	pick: (_peer: string) => {},
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("next-intl", () => {
	const t = (key: string, values: Record<string, unknown> = {}) =>
		[key, ...Object.values(values).filter((v) => typeof v === "string")].join(
			" ",
		);
	return {
		useTranslations: () => Object.assign(t, { rich: t, has: () => true }),
		useLocale: () => "en",
		useFormatter: () => ({ list: (all: string[]) => all.join(", ") }),
	};
});
vi.mock("~/trpc/react", () => {
	const at = (path: string[]): unknown =>
		new Proxy(() => undefined, {
			get: (_, key) => {
				const name = String(key);
				if (name === "useUtils") return () => at([]);
				if (name === "useMutation")
					return () => ({
						mutateAsync: (input: never) => m.write(path.join("."), input),
					});
				if (name === "useQuery") return () => ({ data: null });
				if (name === "fetch") return () => m.read();
				if (name === "invalidate" && path.length === 0)
					return async () => {
						m.rereads += 1;
					};
				if (name === "cancel" || name === "invalidate") return async () => {};
				return at([...path, name]);
			},
		});
	return { api: at([]) };
});
vi.mock("~/components/ui/toast", () => ({
	useToast: () => ({
		saved: (text: string) => m.toasts.push(text),
		failed: (text: string) => m.toasts.push(text),
	}),
}));
vi.mock("~/components/ui/sheet", () => ({
	Sheet: (props: { onSubmit: typeof m.submit; children: unknown }) => {
		m.submit = props.onSubmit;
		return props.children;
	},
}));
vi.mock("~/components/money/money-input", () => ({
	MoneyInput: (props: { onChange: typeof m.type }) => {
		m.type = props.onChange;
		return null;
	},
}));
vi.mock("~/components/ui/input", () => ({
	Input: (props: { onChange: (e: object) => void }) => {
		m.title = (value) => props.onChange({ target: { value } });
		return null;
	},
}));
vi.mock("~/components/money/use-money-locale", () => ({
	useMoneyLocale: () => "en-US",
}));
vi.mock("~/components/money/use-rate-format", () => ({
	useRateFormat: () => ({ typed: () => null }),
}));
vi.mock("~/components/money/money", () => ({ Money: () => null }));
vi.mock("~/components/rows/dates", () => ({
	useRowDates: () => ({ short: () => "" }),
}));
vi.mock("~/components/pickers/date-picker", () => ({ DatePicker: () => null }));
vi.mock("~/components/ui/sheet-changes", () => ({
	SheetChanges: () => null,
	ChangeValue: () => null,
}));
vi.mock("~/features/wealth/sheets/rate-type-chips", () => ({
	RateTypeChips: () => null,
	useRateLabel: () => (type: string) => type,
}));
vi.mock("~/hooks/use-session", () => ({ useSession: () => ({ data: null }) }));
vi.mock("~/features/settle/use-settle", () => ({ useSettle: () => m.settle }));
vi.mock("~/features/settle/settle-form", () => ({ SettleForm: () => null }));
vi.mock("~/features/settle/settle-changes", () => ({ Changes: () => null }));
vi.mock("~/features/settle/settle-preview", () => ({
	SettlePreview: () => null,
}));
vi.mock("~/features/budget/sheets/use-month", () => ({
	useMonth: () => {
		const envelope = (id: string) => ({
			id,
			name: id,
			left: { minor: 900_000, currency: "ARS" },
			target: null,
		});
		const envelopes = [envelope("food"), envelope("fun")];
		return {
			monthKey: 202610,
			data: {
				book: { currency: "ARS" },
				toAssign: { amount: { minor: 900_000, currency: "ARS" } },
			},
			envelopes,
			byId: new Map(envelopes.map((e) => [e.id, e])),
		};
	},
}));
vi.mock("~/features/budget/sheets/pool", () => ({ usePoolName: () => "Pool" }));
vi.mock("~/features/budget/sheets/use-dry-run", () => ({
	useDryRun: () => ({ status: "ready" }),
}));
vi.mock("~/features/budget/sheets/movement-changes", () => ({
	MovementChanges: () => null,
}));
vi.mock("~/features/budget/sheets/envelope-select", () => ({
	POOL: "pool",
	EnvelopeSelect: (props: { onChange: typeof m.pick }) => {
		m.pick = props.onChange;
		return null;
	},
}));

const noAnswer = () => new TypeError("Failed to fetch");
const refused = (problem: string) =>
	Object.assign(new Error(problem), {
		data: { code: "CONFLICT", httpStatus: 409, problem },
	});

let root: Root;
const show = (element: ReturnType<typeof createElement>) =>
	act(async () => root.render(element));
const type = (text: string) => act(async () => m.type(text));
/** Presses Save; what it threw is what the sheet would show. */
const save = (ms = 0) =>
	act(async () => {
		const end = m.submit().catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(ms);
		await end;
	});

beforeEach(() => {
	vi.useFakeTimers();
	m.toasts = [];
	m.rereads = 0;
	root = createRoot(document.createElement("div"));
});
afterEach(async () => {
	await act(async () => root.unmount());
	vi.useRealTimers();
});

const account = (balance: number, version = 1) => ({
	id: "a",
	name: "Cash",
	type: "CASH",
	kind: "asset",
	amount: { minor: balance * 100, currency: "ARS" },
	home: { minor: balance * 100, currency: "ARS" },
	stored: { version, balance: String(balance) },
	storedSign: 1,
	rateType: null,
	rateTypes: [],
	typeRates: {},
	terms: { apr: null, minimum: null, dueDay: null },
	liquid: true,
	icon: null,
	updated: "2026-10-01",
	valuation: { customRate: null },
});

/** The Update balance sheet over a server that checks what the sheet saw, as wealth.updateAssetBalance does. */
async function openBalance() {
	const server = {
		now: account(1000),
		next: "answered" as "answered" | "lost" | "late",
		isOffline: false,
		presses: 0,
		late: [] as (() => void)[],
		stored: [] as number[],
	};
	m.read = async () => {
		if (server.isOffline) throw noAnswer();
		return server.now;
	};
	const onSaved = vi.fn();
	await show(
		createElement(UpdateBalanceSheet, {
			account: server.now as never,
			onOpenChange: () => {},
			onSaved,
			onSave: async (value, _type, base) => {
				const land = () => {
					if (base.stored?.balance !== server.now.stored.balance)
						throw refused("account_changed");
					server.stored.push(value.minor / 100);
					server.now = account(value.minor / 100);
				};
				server.presses += 1;
				const end = server.next;
				server.next = "answered";
				if (end === "late") {
					server.late.push(land);
					throw noAnswer();
				}
				land();
				if (end === "lost") throw noAnswer();
			},
		}),
	);
	return { server, onSaved };
}

it("Update balance: 500 is found, and nothing else is sent", async () => {
	const { server, onSaved } = await openBalance();
	await type("500");
	server.next = "lost";
	await save();
	expect(server.stored).toEqual([500]);
	expect(onSaved).toHaveBeenCalledTimes(1);
});

it("Update balance: a 500 that lands after the 5000 is refused", async () => {
	const { server, onSaved } = await openBalance();
	await type("500");
	server.next = "late";
	await save(8_000);
	expect(m.toasts).toEqual(["failed"]);
	await type("5000");
	await save();
	expect(server.stored).toEqual([5000]);
	expect(server.late[0]).toThrow("account_changed");
	expect(onSaved).not.toHaveBeenCalled();
});

it("Update balance: a 500 that lands before the 5000 is named, and the 5000 waits for another press", async () => {
	const { server } = await openBalance();
	await type("500");
	server.next = "late";
	await save(8_000);
	await type("5000");
	server.late[0]?.();
	await save();
	expect(server.stored).toEqual([500]);
	await save();
	expect(server.stored).toEqual([500, 5000]);
});

it("Update balance: nothing else is sent until the account could be read", async () => {
	const { server } = await openBalance();
	await type("500");
	server.next = "late";
	server.isOffline = true;
	await save();
	await type("5000");
	await save();
	expect(server.presses).toBe(1);
	// The press above asked again; with the connection back the next one knows.
	server.isOffline = false;
	server.late[0]?.();
	await save();
	expect(server.presses).toBe(1);
	expect(server.stored).toEqual([500]);
	await save();
	expect(server.stored).toEqual([500, 5000]);
});

it("Update balance: the save carries the balance the sheet showed", async () => {
	const sent: unknown[] = [];
	m.write = async (_name, input) => {
		sent.push(input);
		return { undo: null };
	};
	const actions = {
		current: null as ReturnType<typeof useAccountActions> | null,
	};
	const Page = () => {
		actions.current = useAccountActions(
			{ groups: [], closed: [] } as never,
			() => {},
		);
		return null;
	};
	await show(createElement(Page));
	await actions.current?.updateBalance(
		account(1000, 3) as never,
		{ minor: 50_000, currency: "ARS" },
		null,
	);
	expect(sent).toMatchObject([
		{
			assetId: "a",
			newBalance: 500,
			expectedVersion: 3,
			expectedBalance: "1000",
		},
	]);
});

it("Update balance: a count stands over a transfer the page did not see, as ever", async () => {
	const { server } = await openBalance();
	server.now = account(700);
	await type("1500");
	await save();
	expect(server.stored).toEqual([1500]);
	expect(m.toasts).toEqual([]);
});

/** A server that stores a new row once by its id. */
function rowsById() {
	const rows = new Map<string, { id: string; amount: unknown }>();
	const late: (() => void)[] = [];
	const server = {
		rows,
		late,
		next: "answered" as "answered" | "late" | "lost",
	};
	m.write = async (_name, input: { id: string; amount: unknown }) => {
		const land = () => {
			if (rows.has(input.id)) throw refused("id_taken");
			rows.set(input.id ?? `made-${rows.size}`, input);
		};
		const end = server.next;
		server.next = "answered";
		if (end === "late") {
			late.push(land);
			throw noAnswer();
		}
		land();
		if (end === "lost") throw noAnswer();
		const amount = { minor: Number(input.amount) * 100, currency: "ARS" };
		const allocation = { amount };
		return { value: { recorded: true, paymentId: input.id, allocation } };
	};
	return server;
}
const amounts = ({ rows }: ReturnType<typeof rowsById>) =>
	[...rows.values()].map((row) => Number(row.amount));

it("a guest's expense: one is stored, and the sheet ends on it", async () => {
	const server = rowsById();
	const me = {
		isMe: true,
		participantType: "guest",
		participantId: "g",
		leftOn: null,
	};
	await show(
		createElement(GuestAddSheet, {
			view: {
				id: "p",
				name: "Trip",
				today: "2026-10-05",
				primaryCurrency: "ARS",
				members: [me],
			} as never,
			onOpenChange: () => {},
			onChanged: () => {},
		}),
	);
	await act(async () => m.title("Kiosk"));
	await type("500");
	server.next = "lost";
	await save();
	await type("5000");
	await save();
	expect(amounts(server)).toEqual([500]);
	expect(m.toasts).toEqual(["earlier added Kiosk"]);
});

it("two saves that got no answer: nobody can say which one is there, so it is not said", async () => {
	const server = rowsById();
	const settle = { current: null as ReturnType<typeof useNewRow> | null };
	const Form = () => {
		settle.current = useNewRow();
		return null;
	};
	await show(createElement(Form));
	const send = (amount: string) =>
		settle.current?.send({ amount }, amount, (row) =>
			m.write("x", row as never),
		);
	server.next = "late";
	await expect(send("500")).rejects.toThrow("Failed to fetch");
	server.next = "late";
	await expect(send("5000")).rejects.toThrow("Failed to fetch");
	server.late[1]?.();
	await expect(send("6000")).rejects.toThrow("id_taken");
	expect(amounts(server)).toEqual([5000]);
});

/** The Settle up sheet of a page that keeps it mounted, as the People page does. */
function settleSheet() {
	const ana = { key: "ana", type: "shadow", id: "ana", name: "Ana" };
	const onClose = vi.fn();
	const render = (person: typeof ana | null) =>
		show(createElement(SettleSheet, { person: person as never, onClose }));
	return {
		onClose,
		close: () => render(null),
		/** Opens it, or types over what is there. */
		async type(amount: string) {
			const paid = { minor: Number(amount) * 100, currency: "ARS" };
			const answer = { recorded: true, allocation: { amount: paid } };
			m.settle = {
				ctx: { lines: [{}], direction: "incoming" },
				input: { direction: "incoming", amount },
				preview: { value: answer },
			};
			await render(ana);
		},
	};
}

it("Settle up: one payment is stored, and the sheet ends on it", async () => {
	const server = rowsById();
	const sheet = settleSheet();
	await sheet.type("500");
	server.next = "lost";
	await save();
	await sheet.type("5000");
	await save();
	expect(amounts(server)).toEqual([500]);
	expect(m.toasts).toHaveLength(1);
	expect(m.toasts[0]).toMatch(/^earlier toast\.from .*500/);
	expect(sheet.onClose).toHaveBeenCalledTimes(1);
});

describe("Settle up, opened again for the same person, records another payment", () => {
	it.each([
		{ after: "a payment that was found", next: "lost" as const, presses: 2 },
		{ after: "a payment", next: "answered" as const, presses: 1 },
	])("after $after", async ({ next, presses }) => {
		const server = rowsById();
		const sheet = settleSheet();
		await sheet.type("500");
		server.next = next;
		for (let i = 0; i < presses; i++) await save();
		await sheet.close();
		// It is known how each of them ended.
		expect(m.rereads).toBe(0);
		await sheet.type("3000");
		await save();
		expect(amounts(server)).toEqual([500, 3000]);
		expect(m.toasts).toHaveLength(2);
		expect(m.toasts[1]).toMatch(/^toast\.from .*3,000/);
	});

	it("after one that was left without an answer, and the page reads again", async () => {
		const server = rowsById();
		const sheet = settleSheet();
		await sheet.type("500");
		server.next = "late";
		await save();
		expect(m.rereads).toBe(0);
		await sheet.close();
		expect(m.rereads).toBe(1);
		await sheet.type("3000");
		await save();
		expect(amounts(server)).toEqual([3000]);
		expect(m.toasts.at(-1)).toMatch(/^toast\.from .*3,000/);
	});
});

it("Move money: the row of an assign and of a move is one", async () => {
	const sent: string[] = [];
	m.write = async (name, input: { id: string; items?: { id: string }[] }) => {
		sent.push(`${name} ${input.items?.[0]?.id ?? input.id}`);
		throw noAnswer();
	};
	await show(
		createElement(MoveSheet, {
			open: true,
			onClose: () => {},
			month: 202610,
			envelopeId: "food",
			amountMinor: 50_000,
		} as never),
	);
	await save();
	await act(async () => m.pick("fun"));
	await save();
	const [assign, move] = sent.map((one) => one.split(" "));
	expect([assign?.[0], move?.[0]]).toEqual([
		"envelope.assign",
		"envelope.move",
	]);
	expect(move?.[1]).toBe(assign?.[1]);
});
