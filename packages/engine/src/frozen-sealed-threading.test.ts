/**
 * A sealed frozen value source reaches every device path that values the book
 * (PR3c of slice-sealed-frozen-values.md). The source is a getter
 * (`SealedFrozenSource`), read each time a path loads the book.
 *
 * Numbers, ARS blue (1 USD = 1,500 ARS), clock 2026-11-14T15:00Z, hand-derived.
 * Dining is assigned ARS 200,000.00 = 20,000,000 minor and spent
 *   4,450,000 (ARS 30,000.00 plus USD 10 booked at ARS 14,500.00)
 *   + usd20 fresh at 20 x 1,500 = 3,000,000
 *   + usd10, which has three values: fresh 15,000.00 = 1,500,000, the
 *     snapshot's 14,000.00 = 1,400,000, sealed 13,500.00 = 1,350,000.
 * So Dining Left = 20,000,000 - 7,450,000 - usd10:
 *   fresh 11,050,000, snapshot 11,150,000, sealed 11,200,000.
 * The Bills group holds Dining's Left (nothing else moves), so its held figure
 * is the same three numbers.
 *
 * Moving ARS 111,800.00 (11,180,000) out of Dining fits only when Left is at
 * least that: sealed only (11,200,000). Fresh and snapshot refuse it.
 */
import { FigurePass } from "@retrospend/domain/figures/registry";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { deviceBudgetReads, deviceMonthView } from "./budget-figures";
import { budgetReads } from "./budget-reads";
import type { VerdictView } from "./device/compare";
import { createDeviceEngine } from "./device/engine";
import { answerEnvelopeEdit, type EnvelopeOp } from "./device/envelope-book";
import { discardEnvelopeEdit } from "./device/envelope-discard";
import { cursor, fakeDeviceApi } from "./device/fake-api";
import type { MovementOp } from "./device/movement-book";
import { movementPlanOf } from "./device/movement-book";
import { bookGate } from "./device/movement-gate";
import {
	type PendingEntry,
	type PendingSource,
	readOverlaid,
} from "./device/pending";
import type { FigureBasis } from "./device/ports";
import { previewVerdict } from "./device/preview-compare";
import { ENVELOPE_TARGET_ENTITY } from "./envelope-edit-local";
import type { SealedFrozenSource } from "./frozen-sealed";
import {
	BOOK,
	KEY10,
	opened,
	payload,
	sealedKit,
	worldRows,
} from "./frozen-test-world";
import { deviceFrozenUploads } from "./frozen-uploads";
import { MemoryStore } from "./memory-store";
import { deviceMovementState } from "./movement-snapshot";
import { movementRow, NOW, THIS, USER, ZONE } from "./movement-test-world";
import { deviceFigures, readDeviceFigures } from "./registry";

// Wraps the real registry so a test can see how the preview compare builds it.
vi.mock("./registry", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./registry")>();
	return { ...actual, deviceFigures: vi.fn(actual.deviceFigures) };
});

const ID = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ASSIGNED = "200000";
const FRESH = 11_050_000;
const SNAPSHOT = 11_150_000;
const SEALED = 11_200_000;
// Dining spent is 4,450,000 + 3,000,000 + usd10: 8,950,000, 8,850,000, 8,800,000.
const SPENT_SEALED = 8_800_000;
const ars = (minor: number) => ({ minor, currency: "ARS" });

let sealedOf: Awaited<ReturnType<typeof sealedKit>>["sealedOf"];
let idOf: Awaited<ReturnType<typeof sealedKit>>["idOf"];
beforeAll(async () => {
	({ sealedOf, idOf } = await sealedKit());
});

/** The three worlds: nothing kept, the snapshot's value, and the snapshot's with a sealed value on top. */
const worlds = () => ({
	fresh: { rows: worldRows({ assigned: ASSIGNED }), want: FRESH },
	snapshot: {
		rows: worldRows({ assigned: ASSIGNED, snapshot: 1_400_000 }),
		want: SNAPSHOT,
	},
	sealed: {
		rows: worldRows({ assigned: ASSIGNED, snapshot: 1_400_000 }),
		want: SEALED,
	},
});
const sealedSource = (): SealedFrozenSource => {
	const held = sealedOf([
		[idOf(BOOK, KEY10), opened(payload(KEY10, 1_350_000))],
	]);
	return () => held;
};
/**
 * A set of sealed values holding usd10 at `minor`, counting its loads: every
 * load of the book that uses the set asks `idOf` once for the one record.
 */
const tagged = (minor: number) => {
	let loads = 0;
	const base = sealedOf([[idOf(BOOK, KEY10), opened(payload(KEY10, minor))]]);
	const held = {
		...base,
		idOf: (bookId: string, key: string) => {
			loads += 1;
			return base.idOf(bookId, key);
		},
	};
	return { held, loads: () => loads };
};
/** A source that answers `sets[i]` on its i-th read (the last one after that), and counts its reads. */
const sequence = (sets: ReadonlyArray<ReturnType<typeof tagged>>) => {
	let reads = 0;
	const source: SealedFrozenSource = () =>
		(sets[Math.min(reads++, sets.length - 1)] as (typeof sets)[number]).held;
	return { source, reads: () => reads };
};
const none: SealedFrozenSource = () => undefined;
const storeOf = (rows: ReturnType<typeof worldRows>) =>
	new MemoryStore({ rows });

type Dto = NonNullable<Awaited<ReturnType<typeof deviceMonthView>>>;
const diningOf = (dto: Dto | null) =>
	dto?.groups.flatMap((g) => g.envelopes).find((e) => e.id === "dining")?.left
		.minor;

/** A path that reads Dining's Left (and the whole of what it answers, for parity). */
interface Path {
	name: string;
	read(
		store: MemoryStore,
		source?: SealedFrozenSource,
	): Promise<{ dining: number | undefined; whole: unknown }>;
}

const FIGURE_PATHS: Path[] = [
	{
		name: "deviceMonthView",
		read: async (store, source) => {
			const dto = await deviceMonthView(store, USER, () => NOW, source);
			return { dining: diningOf(dto), whole: dto };
		},
	},
	{
		name: "deviceBudgetReads.month",
		read: async (store, source) => {
			const v = await deviceBudgetReads(() => NOW, source).month(
				store,
				USER,
				new FigurePass(),
			);
			return { dining: diningOf(v?.dto ?? null), whole: v?.dto };
		},
	},
	{
		name: "readDeviceFigures (envelope.left)",
		read: async (store, source) => {
			const r = await readDeviceFigures(
				store,
				USER,
				["envelope.left", "budget.holds"],
				{ envelopeId: "dining" },
				() => NOW,
				source,
			);
			return {
				dining: r.readings.get("envelope.left")?.[0]?.minor,
				whole: [...r.readings],
			};
		},
	},
	{
		name: "deviceMovementState",
		read: async (store, source) => {
			const s = await deviceMovementState(store, USER, NOW, source);
			return { dining: s?.snapshot.left("dining", THIS), whole: s?.toAssign };
		},
	},
	{
		name: "budgetReads.movementState",
		read: async (store, source) => {
			const s = await budgetReads(store).movementState(USER, NOW, source);
			return { dining: s?.snapshot.left("dining", THIS), whole: s?.toAssign };
		},
	},
];

describe.each(FIGURE_PATHS)("$name", (path) => {
	it("takes the sealed value over the snapshot's and a fresh one", async () => {
		const w = worlds();
		const sealed = sealedSource();
		expect((await path.read(storeOf(w.fresh.rows))).dining).toBe(FRESH);
		expect((await path.read(storeOf(w.snapshot.rows))).dining).toBe(SNAPSHOT);
		expect((await path.read(storeOf(w.sealed.rows), sealed)).dining).toBe(
			SEALED,
		);
	});

	it("reads the source each time it loads, not once", async () => {
		const store = storeOf(worlds().sealed.rows);
		let held: ReturnType<SealedFrozenSource>;
		const source: SealedFrozenSource = () => held;
		expect((await path.read(store, source)).dining).toBe(SNAPSHOT);
		held = sealedSource()();
		expect((await path.read(store, source)).dining).toBe(SEALED);
		held = undefined;
		expect((await path.read(store, source)).dining).toBe(SNAPSHOT);
	});

	it("without a source, or with one that holds nothing, answers as it did", async () => {
		for (const w of [worlds().fresh, worlds().snapshot]) {
			const plain = await path.read(storeOf(w.rows));
			expect(plain.dining).toBe(w.want);
			for (const source of [none, () => sealedOf([])]) {
				const read = await path.read(storeOf(w.rows), source);
				expect(read.dining).toBe(w.want);
				expect(read.whole).toEqual(plain.whole);
			}
		}
	});
});

describe("deviceBudgetReads.plan and .debt read through the same month view", () => {
	it("load the book through the source, and answer as before without one", async () => {
		const rows = worldRows({ assigned: ASSIGNED, snapshot: 1_400_000 });
		for (const read of ["plan", "debt"] as const) {
			const spy = vi.fn(sealedSource());
			const withSource = await deviceBudgetReads(() => NOW, spy)[read](
				storeOf(rows),
				USER,
				new FigurePass(),
			);
			expect(spy).toHaveBeenCalled();
			const plain = await deviceBudgetReads(() => NOW)[read](
				storeOf(rows),
				USER,
				new FigurePass(),
			);
			expect(withSource).not.toBeNull();
			expect(withSource).toEqual(plain);
		}
	});
});

describe("deviceFrozenUploads takes the same source", () => {
	it("reads it once and uploads nothing while it holds nothing", async () => {
		const store = storeOf(worldRows());
		const spy = vi.fn(sealedSource());
		const out = await deviceFrozenUploads(store, "u1", NOW, spy);
		expect(spy).toHaveBeenCalledTimes(1);
		// usd10 sealed, usd20 left to send: 20 x 1,500 = 3,000,000.
		expect(out.map((u) => [u.payload.key, u.payload.minor])).toEqual([
			["usd20|USD|20|20|2026-11-09|blue", 3_000_000],
		]);
		expect(await deviceFrozenUploads(store, "u1", NOW, none)).toEqual([]);
	});
});

// The device engine, over the world as a disk copy holds it.
const noPersistence = {
	commit: () => undefined,
	beginPull: () => undefined,
	finishPull: () => undefined,
	abandonPull: () => undefined,
	close: () => undefined,
};
const pendingOf = (entries: PendingEntry[]): PendingSource => ({
	entries: () => entries,
	retire: () => undefined,
	takeLeft: () => [],
});
// The pull brings the rate table again, so the double serves the world's rates.
const RATES_AS_OF = "2026-10-14T09:05:00.000Z";
const RATES = {
	asOf: RATES_AS_OF,
	rates: [
		{
			id: "r1",
			currency: "ARS",
			type: "blue",
			date: "2026-10-01T00:00:00.000Z",
			unitsPerUsd: "1500",
		},
		{
			id: "r2",
			currency: "ARS",
			type: "official",
			date: "2026-10-01T00:00:00.000Z",
			unitsPerUsd: "1000",
		},
	],
};
const BASIS: FigureBasis = {
	asOf: cursor("200"),
	cut: cursor("150"),
	at: NOW.toISOString(),
	ratesAsOf: RATES_AS_OF,
	home: "ARS",
	timeZone: ZONE,
	startDay: 1,
};
function engineOver(
	rows: ReturnType<typeof worldRows>,
	o: { sealed?: SealedFrozenSource; entries?: PendingEntry[] } = {},
) {
	return createDeviceEngine(
		fakeDeviceApi({
			basis: BASIS,
			rates: RATES,
			figures: {
				"envelope.left": [ars(SEALED)],
				"envelope.spent": [ars(SPENT_SEALED)],
			},
		}).api,
		USER,
		() => NOW.getTime(),
		{
			storage: async () => ({
				loaded: { rows, cursors: {}, complete: true },
				persistence: noPersistence,
				dispose: async () => undefined,
			}),
			pending: pendingOf(o.entries ?? []),
			sealed: o.sealed,
			warn: vi.fn(),
		},
	);
}

const entry = (
	clientId: string,
	o: Partial<PendingEntry> = {},
): PendingEntry => ({
	clientId,
	entity: "budgetMovements",
	targetId: clientId,
	payload: {},
	bookedAt: NOW.getTime(),
	changes: [],
	changed: [],
	parked: false,
	...o,
});
const queuedMovement = (
	clientId: string,
	row: Partial<ReturnType<typeof movementRow>>,
) =>
	entry(clientId, {
		changes: [
			{
				table: "budgetMovements",
				id: clientId,
				before: null,
				after: movementRow(clientId, row),
			},
		],
	});
const assignOp = (): MovementOp => ({
	kind: "assign",
	body: {
		batchId: ID(1001),
		month: THIS,
		mode: "add",
		items: [{ id: ID(1), envelopeId: "dining", amount: "1.00" }],
	},
});
const moveOp = (amount: string): MovementOp => ({
	kind: "move",
	body: {
		id: ID(2),
		month: THIS,
		from: "dining",
		to: "rent",
		amount,
		kind: "MOVE",
	},
});

// What the server's month read makes of the same book: Dining is Bills, so Left to spend is 0.
const VERDICT: VerdictView = {
	bookId: "book",
	currency: "ARS",
	month: THIS,
	today: "2026-11-14",
	style: "SAVE_FIRST",
	incomplete: false,
	state: "USED_UP",
	action: null,
	lead: { figureId: "budget.leftToSpend", amount: ars(0) as never },
};

describe("the device engine entry", () => {
	it("compare: the device's figures hold against the server's sealed numbers only with the source", async () => {
		const w = worlds();
		const sealed = await engineOver(w.sealed.rows, {
			sealed: sealedSource(),
		}).compare("budget", { envelopeId: ["dining"] });
		expect(sealed?.state).toBe("checked");
		expect(sealed?.classes["envelope.left:dining"]).toBe("match");
		expect(sealed?.classes["envelope.spent:dining"]).toBe("match");
		// Without it the device holds the snapshot's number, which is not the server's here.
		for (const sources of [undefined, none]) {
			const report = await engineOver(w.sealed.rows, {
				sealed: sources,
			}).compare("budget", { envelopeId: ["dining"] });
			expect(report?.classes["envelope.left:dining"]).not.toBe("match");
			expect(report?.classes["envelope.spent:dining"]).not.toBe("match");
		}
	});

	it("compare: a read's figures and verdict are one read of the source", async () => {
		const used = async (server: () => Promise<VerdictView | null>) => {
			const set = tagged(1_350_000);
			const seq = sequence([set]);
			await engineOver(worlds().sealed.rows, { sealed: seq.source }).compare(
				"budget",
				{},
				server,
			);
			return { reads: seq.reads(), loads: set.loads() };
		};
		// The device holds its verdict only when the server gave one: that is one
		// more load of the book, from the same pinned values, not one more read.
		const withVerdict = await used(async () => VERDICT);
		const without = await used(async () => null);
		expect(without.loads).toBeGreaterThan(0);
		expect(withVerdict.loads).toBeGreaterThan(without.loads);
		expect(withVerdict.reads).toBe(without.reads);
	});

	it("bookMovement: the answer's Left before is the sealed number", async () => {
		const w = worlds();
		const left = async (rows: typeof w.fresh.rows, s?: SealedFrozenSource) => {
			const answer = await engineOver(rows, { sealed: s }).bookMovement(
				assignOp(),
				{ budgetMoves: true },
			);
			if (answer.kind !== "booked") throw new Error(JSON.stringify(answer));
			return answer.result.envelopes[0]?.before;
		};
		expect(await left(w.fresh.rows)).toEqual(ars(FRESH));
		expect(await left(w.snapshot.rows)).toEqual(ars(SNAPSHOT));
		expect(await left(w.sealed.rows, sealedSource())).toEqual(ars(SEALED));
	});

	it("bookMovement: a move that fits only the sealed Left is booked with the source and refused without", async () => {
		const w = worlds();
		const answered = async (s?: SealedFrozenSource) =>
			(
				await engineOver(w.sealed.rows, { sealed: s }).bookMovement(
					moveOp("111800"),
					{ budgetMoves: true },
				)
			).kind;
		expect(await answered(sealedSource())).toBe("booked");
		expect(await answered()).toBe("refused");
		expect(await answered(none)).toBe("refused");
	});

	// A pull can land while a booking runs. The booking reads the book for the
	// answer's before and after (and the gate), so a source that changes between
	// reads would value them apart: the assign of 1.00 (100 minor) would then
	// show a difference other than 100. One operation sees one set; the next one
	// sees the newer set.
	it("bookMovement: one booking sees one set, the next booking the newer one", async () => {
		const [older, newer] = [tagged(1_350_000), tagged(1_300_000)];
		const seq = sequence([older, newer]);
		const engine = engineOver(worlds().sealed.rows, { sealed: seq.source });
		const assign = async () => {
			const answer = await engine.bookMovement(assignOp(), {
				budgetMoves: true,
			});
			if (answer.kind !== "booked") throw new Error(JSON.stringify(answer));
			return answer.result.envelopes[0];
		};
		const one = await assign();
		expect(one?.before).toEqual(ars(SEALED));
		expect(one?.after).toEqual(ars(SEALED + 100));
		expect(older.loads()).toBeGreaterThanOrEqual(3);
		expect(newer.loads()).toBe(0);
		// usd10 at 1,300,000: Left is 20,000,000 - 7,450,000 - 1,300,000.
		const two = await assign();
		expect(two?.before).toEqual(ars(11_250_000));
		expect(two?.after).toEqual(ars(11_250_100));
		expect(seq.reads()).toBe(2);
	});

	it("bookMovement cover: the source's Left before is the sealed number", async () => {
		const w = worlds();
		const answer = await engineOver(w.sealed.rows, {
			sealed: sealedSource(),
		}).bookMovement(
			{
				kind: "cover",
				body: {
					id: ID(3),
					month: THIS,
					envelopeId: "rent",
					from: "dining",
					amount: "1000",
				},
			},
			{ budgetMoves: true },
		);
		if (answer.kind !== "booked") throw new Error(JSON.stringify(answer));
		expect(
			answer.result.envelopes.find((e) => e.id === "dining")?.before,
		).toEqual(ars(SEALED));
	});

	describe("bookEnvelopeEdit", () => {
		const booked = async (op: EnvelopeOp, s?: SealedFrozenSource) => {
			const answer = await engineOver(worlds().sealed.rows, {
				sealed: s,
			}).bookEnvelopeEdit(op, { envelopeEdits: true });
			if (answer.kind !== "booked") throw new Error(JSON.stringify(answer));
			return answer;
		};
		// A target's answer (its need is target less Assigned) does not move with a
		// value, so the loads are counted: the gate, the write's state before and
		// after, and the dry run's month view before and after. Dropping the
		// source at any of them lowers the count. The first set serves all five,
		// though the source would answer another set on a second read.
		it("setTarget: all five loads of the book use the one set the source gave first", async () => {
			const op: EnvelopeOp = {
				kind: "setTarget",
				body: {
					id: ID(41),
					envelopeId: "dining",
					kind: "MONTHLY",
					target: {
						kind: "MONTHLY",
						amount: "300000.00",
						mode: "REFILL",
						cadence: "MONTH",
					},
				},
			};
			const [first, later] = [tagged(1_350_000), tagged(1_300_000)];
			const seq = sequence([first, later]);
			await booked(op, seq.source);
			expect(first.loads()).toBe(5);
			expect(later.loads()).toBe(0);
			expect(seq.reads()).toBe(1);
		});

		it("updateEnvelope: the touched envelope's Left before is the sealed number", async () => {
			const op: EnvelopeOp = {
				kind: "updateEnvelope",
				body: { id: ID(42), envelopeId: "dining", name: "Eating out" },
			};
			const left = async (s?: SealedFrozenSource) => {
				const answer = await booked(op, s);
				if (!("left" in answer.result)) throw new Error("no left");
				return answer.result.left.find((l) => l.id === "dining")?.before;
			};
			expect(await left(sealedSource())).toEqual(ars(SEALED));
			expect(await left()).toEqual(ars(SNAPSHOT));
		});
	});

	// M1 assigns into Dining and M2 moves 111,800.00 out of it. Without M1 M2 runs
	// against the book's own Left, which only the sealed value lifts to 11,200,000.
	describe("discardMovement", () => {
		const entries = () => [
			queuedMovement(ID(11), { toEnvelopeId: "dining", amount: "100000" }),
			queuedMovement(ID(12), {
				fromEnvelopeId: "dining",
				toEnvelopeId: "rent",
				amount: "111800",
				kind: "MOVE",
			}),
		];
		it("lets the first go only when the later move still fits the sealed Left", async () => {
			const w = worlds();
			const verdict = async (s?: SealedFrozenSource) =>
				(
					await engineOver(w.sealed.rows, {
						sealed: s,
						entries: entries(),
					}).discardMovement(ID(11))
				).kind;
			expect(await verdict(sealedSource())).toBe("ok");
			expect(await verdict()).toBe("dependent");
			expect(await verdict(none)).toBe("dependent");
		});

		it("the check reads the book several times from one set of sealed values", async () => {
			const [first, later] = [tagged(1_350_000), tagged(1_300_000)];
			const seq = sequence([first, later]);
			const engine = engineOver(worlds().sealed.rows, {
				sealed: seq.source,
				entries: [
					...entries(),
					queuedMovement(ID(13), {
						fromEnvelopeId: "dining",
						toEnvelopeId: "rent",
						amount: "100",
						kind: "MOVE",
					}),
				],
			});
			expect((await engine.discardMovement(ID(11))).kind).toBe("ok");
			expect(first.loads()).toBeGreaterThan(1);
			expect(later.loads()).toBe(0);
			expect(seq.reads()).toBe(1);
		});

		it("the engine's discardEnvelopeEdit hands the source on to the same check", async () => {
			// An unsent target edit of Dining, then the move that needs the sealed Left.
			const edit = entry(ID(10), {
				entity: ENVELOPE_TARGET_ENTITY,
				changes: [],
			});
			const later = entries()[1] as PendingEntry;
			const verdict = async (s?: SealedFrozenSource) =>
				(
					await engineOver(worlds().sealed.rows, {
						sealed: s,
						entries: [edit, later],
					}).discardEnvelopeEdit(ID(10))
				).kind;
			expect(await verdict(sealedSource())).toBe("ok");
			expect(await verdict()).toBe("dependent");
		});

		it("the same through discardEnvelopeEdit, which hands the source on", async () => {
			const w = worlds();
			const verdict = async (s?: SealedFrozenSource) =>
				(
					await discardEnvelopeEdit(
						storeOf(w.sealed.rows),
						entries(),
						1,
						ID(11),
						{ userId: USER, now: NOW, sealed: s },
					)
				).kind;
			expect(await verdict(sealedSource())).toBe("ok");
			expect(await verdict()).toBe("dependent");
		});
	});

	// Hops whose answer does not move with a value (the gate reads the style, the
	// pause and the closes; a replayed SET is rebased on Assigned, which counts
	// movements only; a preview's diff is a delta, which a shift cancels). Each
	// still values the book, so each must load it through the source.
	describe("hops that value the book without showing it", () => {
		const consulted = async (
			run: (s: SealedFrozenSource) => Promise<unknown>,
		) => {
			const spy = vi.fn(sealedSource());
			await run(spy);
			return spy.mock.calls.length;
		};
		const OPEN = { feature: true, engineReady: true };

		it("bookGate loads the book through it", async () => {
			const store = storeOf(worlds().sealed.rows);
			expect(
				await consulted((sealed) =>
					bookGate(store, { userId: USER, now: NOW, sealed }, OPEN),
				),
			).toBe(1);
		});

		it("the overlay's rebase of a queued SET loads the book through it", async () => {
			const set = entry(ID(21), {
				changes: [
					{
						table: "budgetMovements",
						id: ID(21),
						before: null,
						after: movementRow(ID(21), {
							fromEnvelopeId: "dining",
							toEnvelopeId: null,
							amount: "50000",
							kind: "SET",
						}),
						target: 5_000_000,
					},
				],
			});
			const store = storeOf(worlds().sealed.rows);
			expect(
				await consulted((sealed) =>
					readOverlaid(store, [set], 1, () => null, {
						userId: USER,
						now: NOW,
						sealed,
					}),
				),
			).toBeGreaterThan(0);
		});

		it("the engine's overlay carries it to each queued SET's rebase, one set for all", async () => {
			const setOf = (n: number) =>
				entry(ID(n), {
					changes: [
						{
							table: "budgetMovements",
							id: ID(n),
							before: null,
							after: movementRow(ID(n), {
								fromEnvelopeId: "dining",
								toEnvelopeId: null,
								amount: "50000",
								kind: "SET",
							}),
							target: 5_000_000,
						},
					],
				});
			const [first, later] = [tagged(1_350_000), tagged(1_300_000)];
			const seq = sequence([first, later]);
			const engine = engineOver(worlds().sealed.rows, {
				sealed: seq.source,
				entries: [setOf(21), setOf(22)],
			});
			await engine.readWithPending(() => null);
			// Each SET's rebase loads the book: both from the one set read at the start.
			expect(first.loads()).toBe(2);
			expect(later.loads()).toBe(0);
			expect(seq.reads()).toBe(1);
		});

		it("a movement's preview figures load the book through it", async () => {
			const store = storeOf(worlds().sealed.rows);
			const spy = vi.fn(sealedSource());
			const who = { userId: USER, now: NOW, sealed: spy };
			const verdict = await previewVerdict(
				{
					store,
					userId: USER,
					cursors: {} as never,
					entries: [],
					settledPull: 1,
					now: () => NOW,
					sealed: spy,
				},
				["m"],
				() => {
					const plan = movementPlanOf(assignOp(), who);
					return { id: plan.id, touches: plan.touches, write: plan.write };
				},
				{ changes: [], unchanged: [], unavailable: [] },
			);
			expect(verdict.outcome).not.toBe("skipped");
			expect(spy).toHaveBeenCalled();
		});

		// No write the preview compare takes touches a budget figure yet, so its
		// figures never read the book; the wiring is checked at the registry call.
		it("the engine's preview compares build the figures with it", async () => {
			const [first, later] = [tagged(1_350_000), tagged(1_300_000)];
			const seq = sequence([first, later]);
			const engine = engineOver(worlds().sealed.rows, { sealed: seq.source });
			const none = { changes: [], unchanged: [], unavailable: [] };
			vi.mocked(deviceFigures).mockClear();
			await engine.comparePreview(
				{
					kind: "create",
					body: {
						id: "e9",
						title: "Lunch",
						amount: "10",
						currency: "ARS",
						date: "2026-11-10",
					},
				},
				none,
			);
			await engine.comparePreviewBulk(
				{ kind: "deleteMany", ids: ["usd10"] },
				none,
			);
			const built = vi.mocked(deviceFigures).mock.calls;
			expect(built).toHaveLength(2);
			// Each compare pins once: reading the figures' source again gives the same set.
			built.forEach(([deps], i) => {
				const set = [first, later][i]?.held;
				expect(deps?.sealed?.()).toBe(set);
				expect(deps?.sealed?.()).toBe(set);
			});
			expect(seq.reads()).toBe(2);
		});

		it("an envelope edit's month views load the book through it", async () => {
			const store = storeOf(worlds().sealed.rows);
			const spy = vi.fn(sealedSource());
			const answer = await answerEnvelopeEdit(
				{
					store,
					entries: [],
					settledPull: 1,
					engineReady: true,
					feature: true,
					userId: USER,
					now: NOW,
					sealed: spy,
				},
				{
					kind: "updateEnvelope",
					body: {
						id: ID(31),
						envelopeId: "dining",
						name: "Eating out",
						expectedVersion: 0,
					},
				} as never,
			);
			expect(answer.kind).toBe("booked");
			expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
		});
	});
});
