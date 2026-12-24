/**
 * The phone and the server give one answer. A phone on a protected account
 * runs the server's own handlers over its rows in memory (packages/device-db),
 * so this runs one scenario on both, reads and then every personal write with
 * its preview and undo, and compares each answer, refusals and signed undo
 * tokens included. phone-routes.ts pins which routes that must cover.
 */
import { contract } from "@retrospend/api-contract";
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
import { phones } from "./device-side";
import {
	ELSEWHERE,
	OTHER_GROUPS,
	PERSONAL_GROUPS,
	PHONE_ROUTES,
} from "./phone-routes";
import type { Answer } from "./run-route";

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
	/** Rows that ended differently. */
	rows: string[];
	/** The same for a second phone that was only given the first one's changes. */
	replayed: string[];
}[] = [];

beforeAll(async () => {
	await seedRates();
	await seedParityRates(7);
	const server: Ran[] = [];
	for (const profile of PROFILES)
		server.push(await runOnServer(profile, SMALL_SIZE));
	const nextPhone = await phones();
	for (const ran of server) {
		const side = nextPhone();
		side.db.load(ran.start);
		const tx = side.db.begin();
		const phone = await runOnPhone(side, ran);
		const other = nextPhone();
		other.db.load(ran.start);
		for (const { table, id, after } of side.db.changesSince(tx))
			if (after) other.db.load([{ table, id, row: after }]);
			else other.db.unload([{ table, id }]);
		const held = await heldRows(side);
		runs.push({
			ran,
			phone,
			wrong: mismatches(ran, phone),
			rows: rowMismatches(ran, held),
			replayed: rowMismatches({ ...ran, end: held }, await heldRows(other)),
		});
	}
}, 300_000);

describe("the phone answers as the server does", () => {
	for (const [number, route] of Object.entries(PHONE_ROUTES))
		it(`${number}: ${route} answers the same on the phone and the server`, () => {
			expect(runs).toHaveLength(PROFILES.length);
			expect(runs.flatMap((r) => r.wrong.get(route) ?? [])).toEqual([]);
			// Two equal refusals prove little: each ledger got an answer too.
			for (const { phone } of runs)
				expect(
					phone.filter((a) => a.route === route && !a.refused).length,
				).toBeGreaterThan(0);
		});

	it("covers only listed routes", () => {
		const listed = new Set(Object.values(PHONE_ROUTES));
		const called = new Set(runs.flatMap((r) => r.phone.map((a) => a.route)));
		expect([...called].filter((route) => !listed.has(route))).toEqual([]);
	});
});

describe("the rows", () => {
	it("end the same on the phone and the server", () => {
		expect(runs.flatMap((r) => r.rows)).toEqual([]);
	});

	it("are all in what changesSince gives", () => {
		expect(runs.flatMap((r) => r.replayed)).toEqual([]);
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
