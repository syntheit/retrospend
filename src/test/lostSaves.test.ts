// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CarryOverspend } from "~/features/budget/sheets/carry-overspend";
import { FromWealthSheet } from "~/features/budget/sheets/from-wealth-sheet";
import { RaiseLimitSheet } from "~/features/budget/sheets/limit-sheet";
import { MoveSheet } from "~/features/budget/sheets/move-sheet";
import { PayDebtSheet } from "~/features/budget/sheets/pay-debt-sheet";
import { PlanSheet } from "~/features/budget/sheets/plan-sheet";
import { ReconcileSheet } from "~/features/budget/sheets/reconcile-sheet";
import { RuleEditor } from "~/features/budget/sheets/rule-editor";
import { WelcomeBackSheet } from "~/features/budget/sheets/welcome-back-sheet";
import { GuestAddSheet } from "~/features/project/shared/guest-add-sheet";
import { NewProjectSheet } from "~/features/projects/new-project-sheet";
import { SettleSheet } from "~/features/settle/settle-sheet";
import { UpdateBalanceSheet } from "~/features/wealth/sheets/update-balance-sheet";
import { useAccountActions } from "~/features/wealth/use-account-actions";
import { useNewRow } from "~/lib/use-new-row";
import { keyedServer } from "./keyed-server";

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
	/** The amount field of each currency. */
	typeIn: {} as Record<string, (text: string) => void>,
	/** The sheet's segmented control. */
	choose: (_value: string) => {},
	title: (_text: string) => {},
	toasts: [] as string[],
	/** Where the page went. */
	went: [] as string[],
	/** How often everything on the page was read again. */
	rereads: 0,
	settle: {} as Record<string, unknown>,
	pick: (_peer: string) => {},
	/** The server of the writes that carry a key. */
	keyed: null as unknown as ReturnType<
		typeof import("./keyed-server").keyedServer
	>,
	/** What a query answers, by name. */
	data: {} as Record<string, unknown>,
	/** What a budget sheet's dry run answers. */
	dry: (_input: never): unknown => ({}),
	/** The server says no to every dry run of a budget sheet. */
	isRefused: false,
	/** The Undo of the last toast. */
	undo: undefined as (() => Promise<unknown>) | undefined,
}));

vi.mock("next/navigation", () => ({
	useRouter: () => ({
		refresh() {},
		push: (path: string) => m.went.push(path),
	}),
}));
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
type Keyed = { trpc: { context: { idempotencyKey: string } } };
vi.mock("~/trpc/react", () => {
	const at = (path: string[]): unknown =>
		new Proxy(() => undefined, {
			get: (_, key) => {
				const name = String(key);
				if (name === "useUtils") return () => at([]);
				if (name === "useMutation")
					return (options?: Partial<Keyed>) => ({
						trpc: { path: path.join(".") },
						mutateAsync: (input: never) =>
							options?.trpc
								? m.keyed.write(
										path.join("."),
										input,
										options.trpc.context.idempotencyKey,
									)
								: m.write(path.join("."), input),
					});
				if (name === "useQuery")
					return () => ({ data: m.data[path.join(".")] ?? null });
				if (name === "mutate") return (asked: never) => m.keyed.ask(asked);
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
		saved: (text: string, options?: { undo?: typeof m.undo }) => {
			m.toasts.push(text);
			m.undo = options?.undo;
		},
		failed: (text: string) => m.toasts.push(text),
	}),
}));
vi.mock("~/components/ui/sheet", () => ({
	Sheet: (props: { onSubmit: typeof m.submit; children: unknown }) => {
		m.submit = props.onSubmit;
		return props.children;
	},
	SheetNote: (props: { children: unknown }) => props.children,
}));
vi.mock("~/components/money/money-input", () => ({
	MoneyInput: (props: { onChange: typeof m.type; currency: string }) => {
		m.type = props.onChange;
		m.typeIn[props.currency] = props.onChange;
		return null;
	},
}));
vi.mock("~/components/ui/segmented", () => ({
	Segmented: (props: { onChange: typeof m.choose }) => {
		m.choose = props.onChange;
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
vi.mock("~/features/budget/sheets/use-dry-run", async () => {
	const { useEffect, useRef } = await import("react");
	return {
		useDryRun: (run: (input: never) => Promise<unknown>, input: never) => {
			const latest = useRef(run);
			latest.current = run;
			const refused = m.isRefused ? JSON.stringify(input) : null;
			useEffect(() => {
				if (refused)
					latest.current(JSON.parse(refused) as never).catch(() => {});
			}, [refused]);
			if (input === null) return { status: "idle", preview: null };
			if (refused) return { status: "error", preview: null, code: null };
			return { status: "ready", preview: m.dry(input) };
		},
	};
});
vi.mock("~/features/budget/sheets/movement-changes", () => ({
	MovementChanges: () => null,
}));
vi.mock("~/features/budget/sheets/figure-changes", () => ({
	FigureChanges: () => null,
}));
vi.mock("~/features/budget/sheets/use-month-name", () => ({
	useMonthName: () => String,
}));
vi.mock("~/components/rows/row", () => ({
	Row: () => null,
	RowList: () => null,
	RowSub: () => null,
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
let page: HTMLElement;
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
	m.went = [];
	m.rereads = 0;
	m.keyed = keyedServer();
	m.data = {};
	m.undo = undefined;
	m.isRefused = false;
	page = document.createElement("div");
	root = createRoot(page);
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

const pesos = (minor: number) => ({ minor, currency: "ARS" });
/** What the Undo of the last toast sends. */
async function undone() {
	const sent: unknown[] = [];
	m.write = async (name, input) => sent.push(name, input);
	await act(async () => void (await m.undo?.()));
	return sent;
}
const choose = (value: string) => act(async () => m.choose(value));

/** The Settle up sheet of a page that keeps it mounted, as the People page does. */
function settleSheet() {
	const ana = { key: "ana", type: "shadow", id: "ana", name: "Ana" };
	const onClose = vi.fn();
	const render = (person: typeof ana | null) =>
		show(createElement(SettleSheet, { person: person as never, onClose }));
	m.keyed.answer = (_path, { amount }: { amount: string }) => paid(amount);
	const paid = (amount: string) => ({
		value: {
			recorded: true,
			allocation: { amount: pesos(Number(amount) * 100) },
		},
	});
	return {
		onClose,
		close: () => render(null),
		/** Opens it, or types over what is there. `refusal`: what the dry run answers instead. */
		async type(amount: string, refusal?: "overpay" | "nothing_owed") {
			m.settle = {
				typed: [amount],
				ctx: { lines: [{}], direction: "incoming" },
				input: { direction: "incoming", amount },
				preview: refusal
					? { value: { recorded: false, reason: refusal } }
					: paid(amount),
			};
			await render(ana);
		},
		/** The balance is read again, with nothing in it. */
		async even() {
			m.settle = {
				...m.settle,
				ctx: { lines: [] },
				input: null,
				preview: null,
			};
			await render(ana);
		},
		stored: () =>
			m.keyed.stored.map(({ input }: { input: { amount: string } }) =>
				Number(input.amount),
			),
	};
}
/** Ends the opening on the first press: its words, and an Undo of the id that was sent. */
async function endsOnPayment(
	sheet: ReturnType<typeof settleSheet>,
	words: RegExp,
) {
	expect(m.toasts.at(-1)).toMatch(words);
	expect(sheet.onClose).toHaveBeenCalledTimes(1);
	const [id] = m.keyed.stored.map(
		({ input }: { input: { id: string } }) => input.id,
	);
	expect(id).toEqual(expect.any(String));
	expect(await undone()).toEqual(["people.undoPayment", { paymentId: id }]);
}

it("Settle up: one payment is stored, and the sheet ends on it", async () => {
	const sheet = settleSheet();
	await sheet.type("500");
	m.keyed.next = "late";
	await save(8_000);
	await sheet.type("5000");
	m.keyed.late[0]?.();
	await save();
	expect(sheet.stored()).toEqual([500]);
	expect(m.toasts).toHaveLength(2);
	await endsOnPayment(sheet, /^earlier toast\.from .*500/);
});

describe("Settle up, Ana owes 1,000 and a payment lands late", () => {
	it.each([
		{ first: "1000", next: "1000", refusal: "nothing_owed" as const },
		{ first: "600", next: "600", refusal: "overpay" as const },
		{ first: "600", next: "700", refusal: "overpay" as const },
	])("$first, then $next: $refusal, and the payment is named", async (o) => {
		const sheet = settleSheet();
		await sheet.type(o.first);
		m.keyed.next = "late";
		await save(8_000);
		m.keyed.late[0]?.();
		// Save is off now, so the refused dry run has to ask.
		await sheet.type(o.next, o.refusal);
		await endsOnPayment(
			sheet,
			o.first === o.next ? /^toast\.from / : /^earlier toast\.from .*600/,
		);
		expect(sheet.stored()).toEqual([Number(o.first)]);
	});

	it("1000, and the balance is read again before anything is typed", async () => {
		const sheet = settleSheet();
		await sheet.type("1000");
		m.keyed.next = "late";
		await save(8_000);
		m.keyed.late[0]?.();
		await sheet.even();
		await endsOnPayment(sheet, /^toast\.from .*1,000/);
	});

	it("never says that nothing is owed while the payment is looked for", async () => {
		const sheet = settleSheet();
		await sheet.type("1000");
		m.keyed.next = "lost";
		let answer = () => {};
		const ask = m.keyed.ask.getMockImplementation();
		m.keyed.ask.mockImplementation(async (asked) => {
			await new Promise<void>((done) => {
				answer = done;
			});
			return ask?.(asked) ?? { is: "unknown" };
		});
		await save();
		await sheet.even();
		expect(page.textContent).not.toContain("even");
		await act(async () => answer());
		await endsOnPayment(sheet, /^toast\.from .*1,000/);
		expect(page.textContent).not.toContain("even");
	});

	it("a refusal with nothing lost is only a refusal", async () => {
		const sheet = settleSheet();
		await sheet.type("1001", "overpay");
		expect(m.keyed.asked).toBe(0);
		expect(m.toasts).toEqual([]);
	});
});

describe("Settle up, opened again for the same person, records another payment", () => {
	it.each([
		{ after: "a payment that was found", next: "lost" as const, rereads: 1 },
		{ after: "a payment", next: "answered" as const, rereads: 0 },
	])("after $after", async ({ next, rereads }) => {
		const sheet = settleSheet();
		await sheet.type("500");
		m.keyed.next = next;
		await save();
		await sheet.close();
		// It is known how it ended.
		expect(m.rereads).toBe(rereads);
		await sheet.type("3000");
		await save();
		expect(sheet.stored()).toEqual([500, 3000]);
		expect(m.toasts).toHaveLength(2);
		expect(m.toasts[1]).toMatch(/^toast\.from .*3,000/);
	});

	it("after one that was left without an answer, and the page reads again", async () => {
		const sheet = settleSheet();
		await sheet.type("500");
		m.keyed.next = "late";
		await save();
		expect(m.rereads).toBe(0);
		await sheet.close();
		expect(m.rereads).toBe(1);
		await sheet.type("3000");
		await save();
		expect(sheet.stored()).toEqual([3000]);
		expect(m.toasts.at(-1)).toMatch(/^toast\.from .*3,000/);
	});
});

it("New rule: the first one is stored, and Undo archives it", async () => {
	const onClose = vi.fn();
	await show(
		createElement(RuleEditor, {
			envelopes: [],
			currency: "ARS",
			open: true,
			onClose,
		}),
	);
	// A share in percent has a text field after the name.
	await choose("AMOUNT");
	await act(async () => m.title("Save"));
	await act(async () => m.pick("food"));
	await type("500");
	m.keyed.next = "late";
	await save(8_000);
	await type("5000");
	m.keyed.late[0]?.();
	await save();
	expect(m.keyed.stored).toMatchObject([
		{ input: { action: { kind: "AMOUNT", amountMinor: 50_000 } } },
	]);
	expect(m.toasts).toEqual(["failed", "earlier toast Save"]);
	expect(onClose).toHaveBeenCalledTimes(1);
	const [id] = m.keyed.stored.map(
		({ input }: { input: { id: string } }) => input.id,
	);
	expect(await undone()).toEqual(["envelope.archiveRule", { id }]);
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

/** What the budget sheets are opened with. */
const shell = { open: true, month: 202610 };

describe("a budget sheet: 500 got no answer and lands, with 5000 typed over it", () => {
	const sheets: Record<
		string,
		{
			open: (onClose: () => void) => ReturnType<typeof createElement>;
			/** Every amount goes under the ids of the opening. */
			amountOf: (input: never) => number;
			says: RegExp;
			undoes: (input: { id: string }) => unknown[];
		}
	> = {
		limit: {
			open: (onClose) =>
				createElement(RaiseLimitSheet, {
					...shell,
					onClose,
					envelopeId: "food",
				}),
			amountOf: (i: { amountMinor: number }) => i.amountMinor,
			says: /^earlier toastMonth food .*500/,
			undoes: () => [
				"envelope.revertLimit",
				{ id: expect.any(String), envelopeId: "food" },
			],
		},
		"pay debt": {
			open: (onClose) => createElement(PayDebtSheet, { ...shell, onClose }),
			// The last field is the interest; 1,000 toward the balance is suggested.
			amountOf: (i: { interestMinor: number }) => i.interestMinor,
			says: /^earlier toast Loan .*1,000/,
			undoes: ({ id }) => ["wealth.transfers.delete.save", { transferId: id }],
		},
		reconcile: {
			open: (onClose) => createElement(ReconcileSheet, { ...shell, onClose }),
			amountOf: (i: { bankMinor: number }) => i.bankMinor,
			// The difference is the server's, and may have moved since the dry run.
			says: /^earlier saved$/,
			undoes: ({ id }) => ["envelope.removeAdjustment", { expenseId: id }],
		},
	};
	beforeEach(() => {
		m.data = {
			"entry.catalog": {
				places: [
					{ id: "loan", name: "Loan", liability: true, currency: "ARS" },
				],
			},
			"envelope.interestEstimate": { suggested: pesos(100_000) },
			"envelope.bankCheck": {
				bank: pesos(100),
				holds: pesos(100),
				held: pesos(0),
				accounts: [],
			},
		};
		// The ids of a dry run are of rows that were rolled back.
		m.dry = (i: { amountMinor: number; principalMinor: number }) => ({
			value: {
				limit: pesos(i.amountMinor),
				principal: pesos(i.principalMinor),
				transferId: "rolled-back",
				expenseId: "rolled-back",
				amount: pesos(1),
			},
		});
	});

	it.each(Object.entries(sheets))("%s", async (_name, sheet) => {
		const onClose = vi.fn();
		await show(sheet.open(onClose));
		await type("500");
		m.keyed.next = "late";
		await save(8_000);
		expect(m.toasts).toEqual(["failed"]);
		await type("5000");
		m.keyed.late[0]?.();
		await save();
		expect(m.keyed.stored).toHaveLength(1);
		const { input } = m.keyed.stored[0] as { input: never };
		expect(sheet.amountOf(input)).toBe(50_000);
		expect(m.toasts).toHaveLength(2);
		expect(m.toasts[1]).toMatch(sheet.says);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(await undone()).toEqual(sheet.undoes(input));
	});
});

describe("a budget sheet that sends the same thing twice", () => {
	const plan = {
		available: pesos(50_000),
		rest: pesos(0),
		restOptions: [],
		lines: [{ envelopeId: "food", month: 202610, amount: pesos(50_000) }],
	};
	it("Use my plan: ends on the plan that is stored, and its Undo is of the batch that was sent", async () => {
		m.data = { "envelope.fillFromTargets": plan };
		m.dry = () => ({
			changes: [],
			value: { batchId: "rolled-back", lines: [], rest: pesos(0) },
		});
		const onClose = vi.fn();
		await show(createElement(PlanSheet, { ...shell, onClose }));
		m.keyed.next = "lost";
		await save();
		expect(m.toasts).toEqual(["saved"]);
		expect(onClose).toHaveBeenCalledTimes(1);
		const [batchId] = m.keyed.stored.map(
			({ input }: { input: { batchId: string } }) => input.batchId,
		);
		expect(batchId).toEqual(expect.any(String));
		expect(await undone()).toMatchObject([
			"envelope.undo",
			{ target: { batchId } },
		]);
	});

	it("Use my plan: a late one is found once nothing is left to plan", async () => {
		m.data = { "envelope.fillFromTargets": plan };
		m.dry = () => ({
			changes: [],
			value: { batchId: "x", lines: [], rest: pesos(0) },
		});
		const onClose = vi.fn();
		const open = () => show(createElement(PlanSheet, { ...shell, onClose }));
		await open();
		m.keyed.next = "late";
		await save(8_000);
		m.keyed.late[0]?.();
		m.data = { "envelope.fillFromTargets": { ...plan, lines: [] } };
		await open();
		expect(m.toasts).toEqual(["failed", "saved"]);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("an overspend carried: ends on it", async () => {
		m.dry = () => ({ value: {} });
		const onClose = vi.fn();
		await show(
			createElement(CarryOverspend, {
				envelopeId: "food",
				amountMinor: 50_000,
				name: "Food",
				monthName: "November",
				byId: new Map(),
				poolName: "Pool",
				open: true,
				onClose,
			}),
		);
		m.keyed.next = "late";
		await save(8_000);
		m.keyed.late[0]?.();
		await save();
		expect(m.keyed.stored).toHaveLength(1);
		expect(m.toasts).toEqual(["failed", "toast Food November"]);
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});

describe("Move from Wealth sends both of its writes under one key", () => {
	const onClose = vi.fn();
	const open = () => {
		onClose.mockClear();
		m.data = {
			"entry.catalog": {
				places: [
					{ id: "wise", name: "Wise", currency: "USD", inBudget: false },
				],
			},
		};
		m.dry = () => ({
			value: { to: pesos(14_120_000), transferId: "rolled-back" },
		});
		return show(createElement(FromWealthSheet, { ...shell, onClose }));
	};
	const dollars = (text: string) => act(async () => m.typeIn.USD?.(text));

	it.each(["before", "after"])(
		"USD 100 moved lands %s the 100 that are counted then: one is stored",
		async (when) => {
			await open();
			await dollars("100");
			m.keyed.next = "late";
			await save(8_000);
			await choose("count");
			const land = () => m.keyed.late[0]?.();
			if (when === "before") land();
			await save();
			if (when === "after") expect(land).toThrow("idempotency_key_reused");
			expect(m.keyed.stored.map(({ path }) => path)).toEqual([
				when === "before" ? "entry.transfer.save" : "wealth.income.moveIn.save",
			]);
			// Nothing was typed for what arrived, so the amount is the server's.
			expect(m.toasts.at(-1)).toBe(
				when === "before" ? "earlier saved" : "toastCounted Wise",
			);
			const [id] = m.keyed.stored.map(
				({ input }: { input: { id: string } }) => input.id,
			);
			expect(await undone()).toEqual(
				when === "before"
					? ["wealth.transfers.delete.save", { transferId: id }]
					: [
							"wealth.income.undoMoveIn.save",
							{ id, accountId: "wise", units: "100.00", putIn: null },
						],
			);
		},
	);

	it("10 counted and lost, 55 typed: the 10 is said, and Undo takes 10 back", async () => {
		await open();
		await choose("count");
		await dollars("10");
		m.keyed.next = "late";
		await save(8_000);
		await dollars("55");
		m.keyed.late[0]?.();
		await save();
		expect(m.keyed.stored).toMatchObject([{ input: { units: "10.00" } }]);
		expect(m.toasts.at(-1)).toBe("earlier toastCounted Wise");
		expect(await undone()).toMatchObject([
			"wealth.income.undoMoveIn.save",
			{ units: "10.00" },
		]);
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});

it("Welcome back: what I have now is stored, so start fresh is not", async () => {
	m.data = {
		"envelope.welcomeBackState": {
			months: [],
			bank: { holds: pesos(100_000), bank: pesos(90_000) },
		},
	};
	m.dry = () => ({
		value: { months: [], adjustment: { expenseId: "rolled-back" } },
	});
	const onClose = vi.fn();
	await show(createElement(WelcomeBackSheet, { ...shell, onClose }));
	await choose("SET_HAVE_NOW");
	m.keyed.next = "late";
	await save(8_000);
	await choose("START_FRESH");
	m.keyed.late[0]?.();
	await save();
	expect(m.keyed.stored).toMatchObject([
		{ input: { choice: "SET_HAVE_NOW", amountMinor: 90_000 } },
	]);
	expect(m.toasts.at(-1)).toBe("earlier toast.SET_HAVE_NOW Pool");
	expect(onClose).toHaveBeenCalledTimes(1);
	const [id] = m.keyed.stored.map(
		({ input }: { input: { id: string } }) => input.id,
	);
	expect(await undone()).toEqual([
		"envelope.removeAdjustment",
		{ expenseId: id },
	]);
});

it("a budget sheet whose dry run is refused looks for the save that got no answer", async () => {
	const onClose = vi.fn();
	m.dry = () => ({ value: { limit: pesos(50_000) } });
	await show(
		createElement(RaiseLimitSheet, { ...shell, onClose, envelopeId: "food" }),
	);
	await type("500");
	m.keyed.next = "late";
	await save(8_000);
	m.keyed.late[0]?.();
	m.isRefused = true;
	m.write = async () => {
		throw refused("budget_id_reused");
	};
	await type("5000");
	expect(m.toasts.at(-1)).toMatch(/^earlier toastMonth food .*500/);
	expect(m.keyed.presses).toBe(1);
	expect(onClose).toHaveBeenCalledTimes(1);
});

it("a budget sheet that saves as ever says what the server answered, and sends its key once", async () => {
	const onClose = vi.fn();
	m.dry = () => ({ value: { limit: pesos(1) } });
	m.keyed.answer = () => ({ value: { limit: pesos(50_000) } });
	await show(
		createElement(RaiseLimitSheet, { ...shell, onClose, envelopeId: "food" }),
	);
	await type("500");
	await save(2_000);
	expect(m.toasts).toHaveLength(1);
	expect(m.toasts[0]).toMatch(/^toastMonth food .*500/);
	expect([m.keyed.presses, m.keyed.asked]).toEqual([1, 0]);
	expect(m.rereads).toBe(0);
});

describe("New project: its answer is lost", () => {
	const onOpenChange = vi.fn();
	/** Every project that was made, under a key or without one. */
	const made = () =>
		m.keyed.stored.map(
			({ input }: { input: { id: string; name: string } }) => input,
		);
	beforeEach(async () => {
		onOpenChange.mockClear();
		m.write = async (path, input) => {
			m.keyed.stored.push({ path, input });
			throw noAnswer();
		};
		await show(createElement(NewProjectSheet, { onOpenChange }));
		await act(async () => m.title("Trip"));
		await type("500");
	});

	it("one that is there is found, and its Undo deletes it", async () => {
		await choose("others");
		m.keyed.next = "lost";
		await save();
		expect(made()).toMatchObject([{ name: "Trip", budgetAmount: 500 }]);
		const [project] = made();
		expect(project?.id).toEqual(expect.any(String));
		expect(m.toasts).toEqual(["created Trip"]);
		expect(onOpenChange.mock.calls).toEqual([[false]]);
		expect(m.went).toEqual([`/projects/${project?.id}?add=person`]);
		m.write = async () => ({});
		expect(await undone()).toEqual(["project.delete", { id: project?.id }]);
	});

	it("one that lands late is found by the next press, whose new name makes no second one", async () => {
		m.keyed.next = "late";
		await save(8_000);
		await act(async () => m.title("Journey"));
		m.keyed.late[0]?.();
		await save();
		expect(made()).toMatchObject([{ name: "Trip" }]);
		expect(m.toasts).toEqual(["failed", "earlier created Trip"]);
		expect(onOpenChange.mock.calls).toEqual([[false]]);
		expect(m.went).toEqual([]);
	});
});
