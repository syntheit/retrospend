/**
 * The phone and the server give one answer. A phone on a protected account
 * runs the server's own handlers over its rows in memory (packages/device-db),
 * so this runs one scenario on both, reads and then every personal write with
 * its preview and undo, and compares each answer, refusals and signed undo
 * tokens included. phone-routes.ts pins which routes that must cover.
 */
import { contract, type Money } from "@retrospend/api-contract";
import { type FullRow, HELD_TABLES } from "@retrospend/device-db";
import { toMinor } from "@retrospend/domain/envelope/units";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { seedRates } from "../device-ledger";
import { SMALL_SIZE } from "../parity/ledger";
import { seedParityRates } from "../parity/rates";
import {
	heldRows,
	mismatches,
	type Profile,
	type Ran,
	rowMismatches,
	runOnPhone,
	runOnServer,
} from "./both-sides";
import { hasContent } from "./content";
import { phones } from "./device-side";
import {
	ELSEWHERE,
	OTHER_GROUPS,
	PERSONAL_GROUPS,
	PHONE_ROUTES,
	WITHOUT_CONTENT,
} from "./phone-routes";
import type { Answer } from "./run-route";
import { POINTS, type Point } from "./scenario";
import { seedRateHistory } from "./seed-more";

vi.mock("node:crypto", async (original) => {
	const real = await original<typeof import("node:crypto")>();
	const { seededUuid } = await import("./seeded-ids");
	return { ...real, randomUUID: () => seededUuid() ?? real.randomUUID() };
});

/** Two ledgers a rule could treat apart: an ARS home with blue rates, and a three-decimal home whose month starts on the 28th. */
const PROFILES: Profile[] = [
	{
		ledger: 1,
		home: "ARS",
		timeZone: "America/Argentina/Buenos_Aires",
		startDay: 1,
		defaultRateTypes: { ARS: "blue" },
	},
	{ ledger: 2, home: "KWD", timeZone: "Asia/Kuwait", startDay: 28 },
];

const runs: {
	ran: Ran;
	phone: Answer[];
	/** Calls answered differently, by route. */
	wrong: Map<string, string[]>;
	/** Rows that differ, by the point of the scenario they were read at. */
	rows: Record<Point, string[]>;
	/** What the phone noted in its last book, and what it had to. */
	notes: { is: unknown; should: unknown };
	/** The same for a second phone that was only given the first one's changes. */
	replayed: string[];
	/** Books of that phone, and whether each is marked to be computed again. */
	marked: boolean[];
}[] = [];

/**
 * What a phone alone notes in its book, for a project its person is taken off
 * later (envelope/seen-projects.device.ts).
 */
const noteOf = ({ table, row }: FullRow) =>
	table === "BudgetBook"
		? (row.leftProjects as { seen?: object } | null)?.seen
		: undefined;
/** The rows without it, as the server has them. */
const withoutNote = (r: FullRow): FullRow => {
	if (!noteOf(r)) return r;
	const { seen: _, ...rest } = r.row.leftProjects as { seen?: object };
	const leftProjects = Object.keys(rest).length > 0 ? rest : null;
	return { ...r, row: { ...r.row, leftProjects } };
};
/** The last point of the scenario that has a book. */
const LAST: Point = "before the budget goes";
/** What it has to say: every membership of the person that counts in an envelope. */
const membershipsIn = (rows: readonly FullRow[], userId: string) =>
	Object.fromEntries(
		rows
			.filter(
				({ table, row }) =>
					table === "ProjectParticipant" &&
					row.participantId === userId &&
					row.budgetEnvelopeId,
			)
			.map(({ id, row }) => [
				id,
				{ projectId: row.projectId, envelopeId: row.budgetEnvelopeId },
			]),
	);

/** What `load` adds beside a book: those marks are not synced, so a phone that is given a book makes its own. */
const isLoadMark = ({ table, row }: FullRow) =>
	table === "BudgetDirty" && row.fromMonth === 0;

beforeAll(async () => {
	await seedRates();
	await seedParityRates(7);
	await seedRateHistory();
	const server: Ran[] = [];
	for (const profile of PROFILES)
		server.push(await runOnServer(profile, SMALL_SIZE));
	const nextPhone = await phones();
	for (const ran of server) {
		const side = nextPhone();
		side.db.load(ran.start);
		const tx = side.db.begin();
		const { answers: phone, kept } = await runOnPhone(side, ran);
		const rowsAt = (point: Point) => {
			const [server, held] = [ran.kept[point], kept[point]];
			if (!server?.length || !held?.length) throw new Error(`No rows ${point}`);
			return rowMismatches(ran.start, server, held.map(withoutNote));
		};
		const other = nextPhone();
		other.db.load(ran.start);
		for (const { table, id, after } of side.db.changesSince(tx))
			if (after) other.db.load([{ table, id, row: after }]);
			else other.db.unload([{ table, id }]);
		const given = await heldRows(other);
		runs.push({
			ran,
			phone,
			wrong: mismatches(ran, phone),
			rows: Object.fromEntries(
				POINTS.map((point) => [point, rowsAt(point)]),
			) as Record<Point, string[]>,
			notes: {
				is: kept[LAST]?.flatMap((r) => noteOf(r) ?? []),
				should: [membershipsIn(kept[LAST] ?? [], ran.userId)],
			},
			replayed: rowMismatches(
				ran.start,
				(await heldRows(side)).filter((row) => !isLoadMark(row)),
				given.filter((row) => !isLoadMark(row)),
			),
			marked: given
				.filter(({ table }) => table === "BudgetBook")
				.map(({ id }) =>
					given.some((row) => isLoadMark(row) && row.row.bookId === id),
				),
		});
	}
}, 600_000);

describe("the phone answers as the server does", () => {
	for (const [number, route] of Object.entries(PHONE_ROUTES))
		it(`${number}: ${route} answers the same on the phone and the server`, () => {
			expect(runs).toHaveLength(PROFILES.length);
			expect(runs.flatMap((r) => r.wrong.get(route) ?? [])).toEqual([]);
			// Two equal refusals or two empty lists prove little: each ledger got more.
			const full = runs.map(({ phone }) =>
				phone.some(
					(a) =>
						a.route === route &&
						!a.refused &&
						(route in WITHOUT_CONTENT || hasContent(a.body)),
				),
			);
			expect(full).toEqual(PROFILES.map(() => true));
		});

	it("counts money in the accounts a transfer and its delete move it between", () => {
		// Scenario `counted`: after the transfer, its delete, the undo of that and the last delete.
		const [from, to] = [
			["10", "60", "10", "0"],
			["50", "0", "50", "0"],
		];
		for (const { ran } of runs) {
			const { home } = ran.profile;
			const counts = (name: string) =>
				ran.server
					.map((a) => a.body as { name?: string; countedUnits?: Money })
					.filter((b) => b?.name === name && b.countedUnits)
					.map((b) => b.countedUnits);
			const money = (units: string) => ({
				minor: toMinor(units, home),
				currency: home,
			});
			expect(counts("Pot 0")).toEqual(from.map(money));
			expect(counts("Pot 1")).toEqual(to.map(money));
		}
	});

	it("excuses only routes that never answer more", () => {
		const more = runs.flatMap(({ phone }) =>
			phone.filter((a) => !a.refused && hasContent(a.body)),
		);
		expect(
			more.map((a) => a.route).filter((route) => route in WITHOUT_CONTENT),
		).toEqual([]);
	});

	it("covers only listed routes", () => {
		const listed = new Set(Object.values(PHONE_ROUTES));
		const called = new Set(runs.flatMap((r) => r.phone.map((a) => a.route)));
		expect([...called].filter((route) => !listed.has(route))).toEqual([]);
	});
});

describe("the rows", () => {
	for (const point of POINTS)
		it(`are the same on the phone and the server ${point}`, () => {
			expect(runs.flatMap((r) => r.rows[point])).toEqual([]);
		});

	it("differ only by where the phone noted that each project counts", () => {
		for (const { notes } of runs) {
			expect(notes.is).toEqual(notes.should);
			expect(notes.should).not.toEqual([{}]);
		}
	});

	it("are there to compare in every table", () => {
		const held = runs.map(
			({ ran }) =>
				new Set(
					POINTS.flatMap((point) => ran.kept[point] ?? []).map((r) => r.table),
				),
		);
		expect(
			HELD_TABLES.filter((table) => held.some((has) => !has.has(table))),
		).toEqual([]);
	});

	it("are all in what changesSince gives", () => {
		expect(runs.flatMap((r) => r.replayed)).toEqual([]);
	});

	it("say that a book a phone was given is to be computed again", () => {
		expect(runs.map((r) => r.marked)).toEqual(PROFILES.map(() => [true]));
	});
});

describe("the list of routes", () => {
	it("places every group of the contract", () => {
		expect([...PERSONAL_GROUPS, ...Object.keys(OTHER_GROUPS)].sort()).toEqual(
			Object.keys(contract).sort(),
		);
	});

	it("has every route of a personal group once", () => {
		const personal = Object.entries(contract)
			.filter(([group]) => PERSONAL_GROUPS.includes(group))
			.flatMap(([group, routes]) =>
				Object.keys(routes).map((name) => `${group}.${name}`),
			);
		expect(
			[...Object.values(PHONE_ROUTES), ...Object.keys(ELSEWHERE)].sort(),
		).toEqual(personal.sort());
	});
});
