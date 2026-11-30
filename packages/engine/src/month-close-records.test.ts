/**
 * The month close payloads and their open-time checks (month-close-records.ts).
 * The close under test is a real one: the October close the device makes over
 * the September book (book-close.test.ts header), so the checkpoint and print
 * are what `checkpointAt` produces, not a hand shape. The summary's list of
 * refusals is built from the contract's own schema.
 */
import {
	monthCloseSummarySchema,
	storedCheckpointSchema,
} from "@retrospend/api-contract/budget";
import {
	CryptoError,
	type Json,
	type OpenedRecord,
	openRecord,
	sealRecord,
} from "@retrospend/crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { bookMonthClose } from "./book-close";
import {
	BOOK,
	closeKit,
	OCT,
	SEP,
	storeOf,
	world,
} from "./book-close-test-world";
import {
	MONTH_CLOSE_ACK_SCHEMA_VERSION,
	MONTH_CLOSE_SCHEMA_VERSION,
	type MonthClosePayload,
	monthCloseAckRecord,
	monthCloseRecord,
	PLAN_FUND_ROW_SCHEMA_VERSION,
	planFundRowRecord,
	readMonthClose,
	readMonthCloseAck,
	readPlanFundRow,
} from "./month-close-records";
import { USER } from "./movement-test-world";

let kit: Awaited<ReturnType<typeof closeKit>>;
let payload: MonthClosePayload;
beforeAll(async () => {
	kit = await closeKit();
	const pass = await bookMonthClose({
		store: storeOf(world()),
		userId: USER,
		at: new Date("2026-11-05T15:00:00.000Z"),
		changeId: "chg-1",
		closes: [],
		marks: [],
		lateEntries: () => 0,
	});
	const oct = pass.firstCloses.find((c) => c.month === OCT);
	if (!oct) throw new Error("no October close");
	payload = { ...oct, bookId: BOOK, mode: "AUTO" };
});

const code = (fn: () => unknown) => {
	try {
		fn();
	} catch (e) {
		return e instanceof CryptoError ? e.code : "other";
	}
	return "none";
};
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const expected = () => ({ bookId: BOOK, month: OCT });
/** The close with `over` laid on the payload's own fields, as a record a pull opened. */
const opened = (
	over: Record<string, unknown>,
	schemaVersion = 1,
): OpenedRecord =>
	({
		schemaVersion,
		record: { ...clone(payload), ...over },
	}) as OpenedRecord;
const without = (name: string): OpenedRecord => {
	const record = clone(payload) as unknown as Record<string, unknown>;
	delete record[name];
	return { schemaVersion: 1, record } as OpenedRecord;
};

describe("the close payload", () => {
	it("the real October close reads back as written, through a real seal and open", () => {
		expect(payload.checkpoint?.print).toMatch(/^[\w-]{43}$/);
		expect(payload.summary.month).toBe(OCT);
		const ctx = {
			userId: "u1",
			collectionId: "month-closes",
			entity: 3,
			recordId: kit.closeIdOf(BOOK, OCT),
			version: 1,
		};
		const key = {
			keyId: new Uint8Array(16).fill(7),
			key: new Uint8Array(32).fill(3),
		};
		const sealed = sealRecord(
			kit.p,
			key,
			ctx,
			MONTH_CLOSE_SCHEMA_VERSION,
			monthCloseRecord(payload),
		);
		const back = openRecord(kit.p, () => key.key, ctx, sealed);
		expect(readMonthClose(back, expected())).toEqual(payload);
	});

	it("a close with no checkpoint, a recalc and a covered mark reads too", () => {
		const full: MonthClosePayload = {
			...payload,
			checkpoint: null,
			revision: 2,
			lateEntries: 3,
			marksThrough: "2026-11-12T08:00:00.000Z",
			recalc: {
				changeId: "chg-9",
				at: "2026-11-13T15:00:00.000Z",
				earliestMonth: SEP,
				toAssign: -500,
				envelopes: [{ id: "dining", delta: -500 }],
			},
		};
		expect(
			readMonthClose(
				{ schemaVersion: 1, record: monthCloseRecord(full) },
				expected(),
			),
		).toEqual(full);
	});

	it("a close for another book or another month is missing", () => {
		expect(
			readMonthClose(opened({}), { ...expected(), bookId: "other" }),
		).toBeNull();
		expect(
			readMonthClose(opened({}), { ...expected(), month: SEP }),
		).toBeNull();
		// The payload names the wrong book or month for the id it was opened under.
		expect(readMonthClose(opened({ bookId: "other" }), expected())).toBeNull();
		expect(readMonthClose(opened({ month: SEP }), expected())).toBeNull();
	});

	it("a summary or checkpoint of another month than the close's is missing", () => {
		expect(
			readMonthClose(
				opened({ summary: { ...payload.summary, month: SEP } }),
				expected(),
			),
		).toBeNull();
		expect(
			readMonthClose(
				opened({ checkpoint: { ...payload.checkpoint, month: SEP } }),
				expected(),
			),
		).toBeNull();
	});

	it("another schema version, a missing or an extra field is missing", () => {
		expect(readMonthClose(opened({}, 2), expected())).toBeNull();
		expect(readMonthClose(opened({}, 0), expected())).toBeNull();
		expect(readMonthClose(opened({ extra: 1 }), expected())).toBeNull();
		for (const name of Object.keys(payload))
			expect(readMonthClose(without(name), expected()), name).toBeNull();
	});

	it("a field of the wrong type or range is missing", () => {
		for (const bad of [
			{ mode: "BOT" },
			{ closedAt: "2026-11-05" },
			{ closedAt: "2026-11-05T15:00:00Z" },
			{ closedAt: 5 },
			{ revision: 0 },
			{ revision: 1.5 },
			{ revision: Number.MAX_SAFE_INTEGER + 1 },
			{ lateEntries: -1 },
			{ lateEntries: 0.5 },
			{ marksThrough: "yesterday" },
			{ marksThrough: undefined },
			{ bookId: "" },
			{ month: 202613 },
		])
			expect(
				readMonthClose(opened(bad), expected()),
				JSON.stringify(bad),
			).toBeNull();
	});

	it("a summary the contract refuses, or that the contract would change, is missing", () => {
		const summary = clone(payload.summary) as unknown as Record<
			string,
			unknown
		>;
		const env0 = (payload.summary.envelopes[0] ?? {}) as Record<
			string,
			unknown
		>;
		const mutations: Record<string, unknown>[] = [
			{ ...summary, moneyIn: 1.5 },
			{ ...summary, envelopes: [{ ...env0, rule: "KEEP" }] },
			{ ...summary, envelopes: [{ ...env0, left: "5" }] },
			{ ...summary, held: [{ counterparty: "p", currency: "USD" }] },
			{ ...summary, currency: 5 },
			// A field the schema would drop: a close must not carry what the contract does not know.
			{ ...summary, secretNote: "x" },
			{ ...summary, envelopes: [{ ...env0, note: "x" }] },
		];
		for (const m of mutations) {
			// The list is the contract's: parsing either fails or changes the value.
			const parsed = monthCloseSummarySchema.safeParse(m);
			expect(
				!parsed.success || JSON.stringify(parsed.data) !== JSON.stringify(m),
			).toBe(true);
			expect(
				readMonthClose(opened({ summary: m }), expected()),
				JSON.stringify(m),
			).toBeNull();
		}
		// The optional routing the contract allows reads.
		const links = { ...summary, links: { "cat-dining": "dining" } };
		expect(monthCloseSummarySchema.safeParse(links).success).toBe(true);
		expect(
			readMonthClose(opened({ summary: links }), expected()),
		).not.toBeNull();
	});

	// The contract's checkpoint and recalc schemas check shape (and the month
	// key), not that a date is on the calendar or `at` is an instant: that is
	// the server's reading of its own rows too.
	it("a checkpoint that is not exactly the stored shape is missing", () => {
		const cp = clone(payload.checkpoint) as unknown as Record<string, unknown>;
		const totals = cp.totals as Record<string, unknown>;
		const dropped = (name: string) => {
			const { [name]: _gone, ...rest } = cp;
			return rest;
		};
		const bad: Record<string, unknown>[] = [
			{ ...cp, v: 2 },
			{ ...cp, extra: 1 },
			{ ...cp, print: 5 },
			{ ...cp, carry: { dining: 1.5 } },
			{ ...cp, carry: [] },
			{ ...cp, totals: { ...totals, moneyIn: "1" } },
			{ ...cp, totals: { ...totals, extra: 1 } },
			{ ...cp, totals: { ...totals, fronted: undefined } },
			{ ...cp, missingRates: [{ currency: "USD", date: "2026-10-01" }] },
			{
				...cp,
				missingRates: [
					{ currency: "USD", rateType: "blue", date: "2026-10-01", extra: 1 },
				],
			},
			{ ...cp, approximate: [{ rowId: "r", date: "10/01/2026" }] },
			dropped("approximate"),
			dropped("totals"),
		];
		for (const c of bad)
			expect(
				readMonthClose(opened({ checkpoint: c }), expected()),
				JSON.stringify(c),
			).toBeNull();
		// Missing and approximate rows of the shapes `checkpointAt` makes read.
		const good = {
			...cp,
			missingRates: [
				{ currency: "USD", rateType: "blue", date: "2026-10-01", rowId: "e1" },
				{ currency: "EUR", rateType: null, date: "2026-10-02" },
			],
			approximate: [{ rowId: "e2", date: "2026-10-03" }],
		};
		expect(
			readMonthClose(opened({ checkpoint: good }), expected())?.checkpoint,
		).toEqual(good);
	});

	it("a checkpoint with no approximate list still reads on the server's schema but not as a sealed close", () => {
		const { approximate: _gone, ...old } = clone(payload.checkpoint) as Record<
			string,
			unknown
		>;
		// The server reads rows written before the list existed (the schema's default)...
		expect(storedCheckpointSchema.safeParse(old).success).toBe(true);
		// ...a device writes it always, so a sealed close without it is missing.
		expect(readMonthClose(opened({ checkpoint: old }), expected())).toBeNull();
	});

	it("a recalc that is not exactly the stored shape is missing", () => {
		const recalc = {
			changeId: "c",
			at: "2026-11-13T15:00:00.000Z",
			earliestMonth: SEP,
			toAssign: 0,
			envelopes: [],
		};
		expect(readMonthClose(opened({ recalc }), expected())?.recalc).toEqual(
			recalc,
		);
		for (const bad of [
			{ ...recalc, extra: 1 },
			{ ...recalc, earliestMonth: 13 },
			{ ...recalc, toAssign: 1.5 },
			{ ...recalc, envelopes: [{ id: "e", delta: 0.5 }] },
			{ ...recalc, envelopes: [{ id: "e", delta: 1, extra: 1 }] },
			{ ...recalc, envelopes: "none" },
		])
			expect(
				readMonthClose(opened({ recalc: bad }), expected()),
				JSON.stringify(bad),
			).toBeNull();
	});

	it("will not build a record that would not read back", () => {
		for (const bad of [
			{ revision: 0 },
			{ bookId: "" },
			{ closedAt: "now" },
			{ summary: { ...payload.summary, month: SEP } },
		])
			expect(
				code(() =>
					monthCloseRecord({ ...payload, ...bad } as MonthClosePayload),
				),
			).toBe("invalid_input");
	});
});

describe("the ack payload", () => {
	const ack = {
		bookId: BOOK,
		month: OCT,
		ackRevision: 2,
		acknowledgedAt: "2026-11-06T10:00:00.000Z",
	};
	const open = (over: Record<string, unknown>, schemaVersion = 1) =>
		({ schemaVersion, record: { ...ack, ...over } }) as OpenedRecord;

	it("reads back as written", () => {
		expect(
			readMonthCloseAck(
				{
					schemaVersion: MONTH_CLOSE_ACK_SCHEMA_VERSION,
					record: monthCloseAckRecord(ack),
				},
				expected(),
			),
		).toEqual(ack);
	});

	it("another book, month, version, field set or value is missing", () => {
		expect(
			readMonthCloseAck(open({}), { ...expected(), bookId: "x" }),
		).toBeNull();
		expect(
			readMonthCloseAck(open({}), { ...expected(), month: SEP }),
		).toBeNull();
		expect(readMonthCloseAck(open({ month: SEP }), expected())).toBeNull();
		expect(readMonthCloseAck(open({}, 2), expected())).toBeNull();
		expect(readMonthCloseAck(open({ extra: 1 }), expected())).toBeNull();
		const { acknowledgedAt: _gone, ...short } = ack;
		expect(
			readMonthCloseAck({ schemaVersion: 1, record: short }, expected()),
		).toBeNull();
		for (const bad of [
			{ ackRevision: 0 },
			{ ackRevision: 1.5 },
			{ acknowledgedAt: "2026-11-06" },
			{ bookId: 7 },
		])
			expect(
				readMonthCloseAck(open(bad), expected()),
				JSON.stringify(bad),
			).toBeNull();
	});

	it("will not build a record that would not read back", () => {
		expect(code(() => monthCloseAckRecord({ ...ack, ackRevision: 0 }))).toBe(
			"invalid_input",
		);
	});
});

describe("the funding row payload", () => {
	const row = {
		kind: "PLAN_FUND" as const,
		bookId: BOOK,
		month: OCT,
		envelopeId: "dining",
		batchId: "batch-1",
		minor: 1_200_000,
	};
	const want = {
		bookId: BOOK,
		month: OCT,
		envelopeId: "dining",
		batchId: "batch-1",
	};
	const open = (over: Record<string, unknown>, schemaVersion = 1) =>
		({ schemaVersion, record: { ...row, ...over } }) as OpenedRecord;

	it("reads back as written", () => {
		expect(
			readPlanFundRow(
				{
					schemaVersion: PLAN_FUND_ROW_SCHEMA_VERSION,
					record: planFundRowRecord(row) as { [k: string]: Json },
				},
				want,
			),
		).toEqual(row);
	});

	it("another book, month, envelope or batch, and any other shape, is missing", () => {
		for (const w of [
			{ ...want, bookId: "x" },
			{ ...want, month: SEP },
			{ ...want, envelopeId: "rent" },
			{ ...want, batchId: "batch-2" },
		])
			expect(readPlanFundRow(open({}), w)).toBeNull();
		expect(readPlanFundRow(open({}, 2), want)).toBeNull();
		expect(readPlanFundRow(open({ extra: 1 }), want)).toBeNull();
		for (const bad of [
			{ kind: "ASSIGN" },
			{ minor: 0 },
			{ minor: -5 },
			{ minor: 1.5 },
			{ envelopeId: "" },
			{ month: 202613 },
		])
			expect(readPlanFundRow(open(bad), want), JSON.stringify(bad)).toBeNull();
	});

	it("will not build a record that would not read back", () => {
		expect(code(() => planFundRowRecord({ ...row, minor: 0 }))).toBe(
			"invalid_input",
		);
	});
});
