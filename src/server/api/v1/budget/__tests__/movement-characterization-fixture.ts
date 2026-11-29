/**
 * Shared pieces of the M7 PR0 movement characterization files: an ARS book
 * valued at blue, the two transports (v1 and tRPC) behind one small interface,
 * and readers of the ledger and the figures.
 *
 * The world (all amounts in ARS minor units, so 1,000,000.00 is 100_000_000):
 *   - home currency ARS, Buenos Aires (UTC-3, no DST), the month starting on
 *     the 5th, clock 2026-11-14T15:00Z (Nov 14, 12:00 local), so the current
 *     budget month is 202611 (Nov 5 to Dec 4), the previous 202610, the next
 *     202612;
 *   - blue 1 USD = 1,545 ARS, dated 2026-10-01 (before every row);
 *   - starting money 1,000,000.00: To assign (Not planned yet) 100_000_000;
 *   - Dining spent this month: ARS 40,000.00 plus USD 20 valued at blue,
 *     20 x 1,545 = 30,900.00, so 70,900.00 (7_090_000), nothing assigned yet:
 *     Dining Left -7_090_000. Spending never lowers To assign (only money in
 *     and assigned do), so To assign stays 100_000_000.
 */
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import type {
	AssignInput,
	CoverInput,
	MoveInput,
	MovementResult,
	UndoInput,
} from "~/lib/schemas/envelope";
import { errorFormatter } from "~/server/api/error-formatter";
import { envelopeRouter } from "~/server/api/routers/envelope";
import { createCallerFactory } from "~/server/api/trpc";
import { readFigures } from "~/server/figures/read";
import {
	seedUser,
	setupInput,
} from "~/server/services/envelope/__tests__/pg-fixture";
import { setupEnvelopeBook } from "~/server/services/envelope/setup.mutation";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { makeSession } from "~/test/trpc-test-utils";
import { Prisma } from "~prisma";
import { asMobile, call } from "../../core/__tests__/harness";
import { toV1 } from "./fixtures";

export const ZONE = "America/Argentina/Buenos_Aires";
export const NOW = new Date("2026-11-14T15:00:00Z");
export const BLUE = "1545";
/** Month keys of the default world at NOW. */
export const LAST = 202610;
export const THIS = 202611;
export const NEXT = 202612;

export const uuid = () => randomUUID();

/** Blue is what the book values USD rows at; the setup itself reads official, so it has a rate too (not used by any figure here). */
export async function installRates() {
	const date = new Date("2026-10-01T00:00:00.000Z");
	for (const [type, rate] of [
		["blue", BLUE],
		["official", "1000"],
	] as const)
		await adminDb.exchangeRate.upsert({
			where: { date_currency_type: { date, currency: "ARS", type } },
			create: { date, currency: "ARS", type, rate },
			update: { rate },
		});
}

export interface World {
	userId: string;
	bookId: string;
	ids: Record<string, string>;
	names: Map<string, string>;
	db: Awaited<ReturnType<typeof seedUser>>["db"];
}

/**
 * An ARS book. `spend` adds Dining's two November rows (see the file header);
 * leave it off for worlds that only look at the month window.
 */
export async function arsWorld(
	o: {
		startDay?: number;
		zone?: string;
		setupAt?: Date;
		spend?: boolean;
		clockAfter?: Date;
		/** The profile's time zone after the setup, when it should differ from the book's. */
		profileZone?: string;
		/** The book's currency (default ARS); the home currency follows it. */
		currency?: string;
		/** Starting money in the book currency's minor units (default 100_000_000). */
		startingMinor?: number;
		/** The budget style (default Save first, which plans nothing at setup). */
		style?: "FLEX" | "EVERY_DOLLAR" | "SAVE_FIRST";
	} = {},
): Promise<World> {
	vi.setSystemTime(o.setupAt ?? NOW);
	const zone = o.zone ?? ZONE;
	const s = await seedUser();
	await adminDb.user.update({
		where: { id: s.user.id },
		data: {
			homeCurrency: o.currency ?? "ARS",
			fiscalMonthStartDay: o.startDay ?? 5,
			timeZone: zone,
		},
	});
	await forUser(s.user.id).apply(setupEnvelopeBook, {
		...setupInput(s),
		...(o.style ? { style: o.style } : {}),
		startingMoneyMinor: o.startingMinor ?? 100_000_000,
		currency: o.currency ?? "ARS",
		timeZone: zone,
	});
	const book = await adminDb.budgetBook.findFirstOrThrow({
		where: { createdById: s.user.id },
		include: { envelopes: true },
	});
	if (o.profileZone)
		await adminDb.user.update({
			where: { id: s.user.id },
			data: { timeZone: o.profileZone },
		});
	await adminDb.bookPeriod.updateMany({
		where: { bookId: book.id },
		data: { rateType: "blue" },
	});
	if (o.spend !== false) {
		const row = (amount: string, currency: string, at: string) => {
			const n = new Prisma.Decimal(amount);
			return fixtureDb.expense.create({
				data: {
					userId: s.user.id,
					title: "Row",
					amount: n,
					currency,
					date: new Date(at),
					categoryId: s.dining,
					amountInUSD: currency === "USD" ? n : n.div(BLUE).toDecimalPlaces(8),
					exchangeRate: currency === "USD" ? 1 : new Prisma.Decimal(BLUE),
					pricingSource: "MANUAL",
					direction: "OUT",
					entryKind: "STANDARD",
				},
			});
		};
		await row("40000", "ARS", "2026-11-06T15:00:00Z");
		await row("20", "USD", "2026-11-07T15:00:00Z");
	}
	vi.setSystemTime(o.clockAfter ?? NOW);
	return {
		userId: s.user.id,
		bookId: book.id,
		ids: Object.fromEntries(book.envelopes.map((e) => [e.name, e.id])),
		names: new Map(book.envelopes.map((e) => [e.id, e.name])),
		db: s.db,
	};
}

/** What a write answered, or how it was refused, the same shape from both transports. */
export type Outcome =
	| { ok: true; result: MovementResult; undo: unknown }
	| {
			ok: false;
			/** v1: the HTTP status; tRPC: its HTTP status for the code. */
			status: number;
			/** v1: the problem code; tRPC: the TRPCError code. */
			code: string;
			/** v1: the whole problem body; tRPC: message, domain cause, formatted shape. */
			body: Record<string, unknown>;
	  };

export type Preview = {
	result: MovementResult;
	changes: { id: string; before: unknown; after: unknown; delta: unknown }[];
};

export interface Wire {
	name: "v1" | "trpc";
	assign(i: AssignInput): Promise<Outcome>;
	move(i: MoveInput): Promise<Outcome>;
	cover(i: CoverInput): Promise<Outcome>;
	undo(i: UndoInput): Promise<Outcome>;
	preview: {
		assign(i: AssignInput): Promise<Preview>;
		move(i: MoveInput): Promise<Preview>;
		cover(i: CoverInput): Promise<Preview>;
		undo(i: UndoInput): Promise<Preview>;
	};
}

const HTTP: Record<string, number> = {
	BAD_REQUEST: 400,
	NOT_FOUND: 404,
	CONFLICT: 409,
};

/** v1 bodies carry `amount` text, not `amountMinor`; the sender is a mobile session from a file-own address. */
export function v1Wire(
	w: World,
	headersOf: (userId: string) => Promise<Record<string, string>>,
): Wire {
	const post = async (path: string, body: unknown) => {
		const res = await call(path, {
			method: "POST",
			headers: await headersOf(w.userId),
			body: toV1(body),
			idempotent: true,
		});
		const text = await res.text();
		return { res, json: JSON.parse(text) as Record<string, unknown> };
	};
	const write = async (path: string, body: unknown): Promise<Outcome> => {
		const { res, json } = await post(path, body);
		if (res.ok)
			return {
				ok: true,
				result: json.result as MovementResult,
				undo: json.undo,
			};
		return {
			ok: false,
			status: res.status,
			code: String(json.code),
			body: json,
		};
	};
	const preview = async (path: string, body: unknown): Promise<Preview> => {
		const { res, json } = await post(`${path}/preview`, body);
		if (!res.ok) throw new Error(`preview ${path} ${res.status}`);
		return {
			result: (json.detail as { result: MovementResult }).result,
			changes: json.changes as Preview["changes"],
		};
	};
	return {
		name: "v1",
		assign: (i) => write("/budget/assign", i),
		move: (i) => write("/budget/move", i),
		cover: (i) => write("/budget/cover", i),
		undo: (i) => write("/budget/movements/undo", i),
		preview: {
			assign: (i) => preview("/budget/assign", i),
			move: (i) => preview("/budget/move", i),
			cover: (i) => preview("/budget/cover", i),
			undo: (i) => preview("/budget/movements/undo", i),
		},
	};
}

/** The web's envelope router, called as that user. */
export function trpcWire(w: World, requestZone = ZONE): Wire {
	const caller = () =>
		createCallerFactory(envelopeRouter)({
			session: makeSession({ id: w.userId }),
			db: w.db,
			headers: new Headers({ "x-timezone": requestZone }),
		});
	const write = async (run: () => Promise<unknown>): Promise<Outcome> => {
		try {
			const done = (await run()) as { value: MovementResult; undo: unknown };
			return { ok: true, result: done.value, undo: done.undo };
		} catch (error) {
			const e = error as {
				code: string;
				message: string;
				cause?: { code?: string; availableMinor?: number };
			};
			return {
				ok: false,
				status: HTTP[e.code] ?? 500,
				code: e.code,
				body: {
					message: e.message,
					cause: {
						code: e.cause?.code,
						availableMinor: e.cause?.availableMinor,
					},
					// What the tRPC handler's error formatter adds to the wire shape.
					formatted: errorFormatter({
						shape: { message: e.message, data: {} },
						error: error as never,
					}),
				},
			};
		}
	};
	const preview = async (run: () => Promise<unknown>): Promise<Preview> => {
		const p = (await run()) as {
			value: MovementResult;
			changes: Preview["changes"];
		};
		return { result: p.value, changes: p.changes };
	};
	return {
		name: "trpc",
		assign: (i) => write(() => caller().assign(i)),
		move: (i) => write(() => caller().move(i)),
		cover: (i) => write(() => caller().cover(i)),
		undo: (i) => write(() => caller().undo(i)),
		preview: {
			assign: (i) => preview(() => caller().assignPreview(i)),
			move: (i) => preview(() => caller().movePreview(i)),
			cover: (i) => preview(() => caller().coverPreview(i)),
			undo: (i) => preview(() => caller().undoPreview(i)),
		},
	};
}

/** The ledger as [kind, from, to, minor, month, batch is set, reverts] in the order written. */
export async function ledger(w: World) {
	const rows = await adminDb.budgetMovement.findMany({
		where: { bookId: w.bookId },
		orderBy: [{ createdAt: "asc" }, { id: "asc" }],
	});
	const name = (id: string | null) => (id ? (w.names.get(id) ?? id) : null);
	return rows.map((r) => ({
		id: r.id,
		kind: r.kind,
		from: name(r.fromEnvelopeId),
		to: name(r.toEnvelopeId),
		minor: Math.round(Number(r.amount.toString()) * 100),
		month: r.month,
		batchId: r.batchId,
		revertsId: r.revertsId,
	}));
}

/**
 * The ledger's rows as shapes in a fixed order. The suite fakes Date, and
 * Prisma stamps createdAt from it, so every row of a test shares one
 * createdAt and the ledger's own order between them is by id (random): tests
 * compare the set of rows, never their order.
 */
export const shapes = (
	rows: Pick<LedgerRow, "kind" | "from" | "to" | "minor" | "month">[],
) =>
	rows
		.map(shape)
		.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

/** Rows written after the setup's own (it assigns nothing: SAVE_FIRST). */
export type LedgerRow = Awaited<ReturnType<typeof ledger>>[number];
export const shape = (
	r: Pick<LedgerRow, "kind" | "from" | "to" | "minor" | "month">,
) => [r.kind, r.from, r.to, r.minor, r.month] as const;

const FIGURES = [
	"budget.notPlannedYet",
	"budget.leftToSpend",
	"envelope.left",
] as const;

/** The three figures a movement moves, as minor units, for one envelope's `envelope.left`. */
export async function figures(w: World, envelope = "Dining") {
	const got = await readFigures(w.userId, FIGURES, {
		envelopeId: w.ids[envelope],
	});
	const minor = (id: string) => {
		const v = got.get(id);
		if (!v || v.length !== 1) throw new Error(`${id} is not one amount`);
		return v[0]?.minor;
	};
	return {
		notPlannedYet: minor("budget.notPlannedYet"),
		leftToSpend: minor("budget.leftToSpend"),
		left: minor("envelope.left"),
	};
}

/** The words of a refusal: v1's problem detail, tRPC's message (the same sentence from the domain error). */
export const says = (o: Outcome) => {
	if (o.ok) throw new Error("expected a refusal");
	return String(o.body.detail ?? o.body.message);
};

export const ars = (minor: number) => ({ minor, currency: "ARS" });

/** An answer without the ids and stamps the engine makes for each run, rows ordered by amount then kind. */
export function answerShape(result: MovementResult) {
	return {
		movements: result.movements
			.map(({ id: _id, createdAt: _at, batchId: _b, revertsId: _r, ...r }) => r)
			.sort(
				(a, b) =>
					a.amount.minor - b.amount.minor || a.kind.localeCompare(b.kind),
			),
		envelopes: [...result.envelopes].sort(
			(a, b) => a.after.minor - b.after.minor || a.id.localeCompare(b.id),
		),
		toAssign: result.toAssign,
	};
}

export function assignBody(
	w: World,
	items: [envelope: string, amountMinor: number][],
	o: { month?: number; mode?: "add" | "set"; batchId?: string } = {},
): AssignInput {
	return {
		batchId: o.batchId ?? uuid(),
		month: o.month ?? THIS,
		mode: o.mode ?? "add",
		items: items.map(([envelope, amountMinor]) => ({
			id: uuid(),
			envelopeId: w.ids[envelope] as string,
			amountMinor,
		})),
	};
}

export function moveBody(
	w: World,
	from: string | null,
	to: string | null,
	amountMinor: number,
	kind: MoveInput["kind"] = "MOVE",
	month = THIS,
): MoveInput {
	return {
		id: uuid(),
		month,
		from: from ? (w.ids[from] as string) : null,
		to: to ? (w.ids[to] as string) : null,
		amountMinor,
		kind,
	};
}

export { adminDb, asMobile };
