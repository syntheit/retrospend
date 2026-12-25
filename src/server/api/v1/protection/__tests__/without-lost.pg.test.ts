/**
 * Turning off with rows missing, through the ordinary commit: whatever is lost,
 * what `cutLoose` leaves is accepted, no kept account's balance moves, and the
 * budget and the accounts still answer. Each round loses 1 to 8 rows of random
 * tables on top of what the rounds before it lost.
 */
import type { RecordModel } from "@retrospend/api-contract/protection-inventory";
import {
	recordKey,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	addKeys,
	cleanUpKeys,
	fullAccount,
} from "~/server/services/protection/switch-test-support";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import {
	type Cut,
	type CutContext,
	cutLoose,
} from "../../../../../../packages/device-account/src/without-lost";
import { adminDb, call } from "../../core/__tests__/harness";
import { ipFor } from "../../vault/__tests__/vault-route-support";
import { givePicture } from "./switch-copies";
import {
	newPhone,
	openVault,
	type Phone,
	protect,
	stage,
	turnOff,
} from "./switch-phone";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 240_000 });

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

let rates: RateSeed;
beforeAll(async () => {
	rates = await seedParityRates(30);
}, 120_000);
afterAll(async () => {
	await dropParityRates(rates);
	await cleanUpKeys();
});

const contextOf = (userId: string): CutContext => ({
	userId,
	rateTypeOf: () => "blue",
	defaultName: "Everything else",
});

/** mulberry32: the same losses for a seed every time. */
function randomOf(seed: number) {
	let a = seed;
	return (below: number) => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
	};
}

/** Takes `count` rows away: a random table each time, so the few that hold the budget together go as often as an expense. */
function lose(
	rows: readonly WireRecord[],
	count: number,
	random: (below: number) => number,
) {
	const left = [...rows];
	const lost: string[] = [];
	for (let i = 0; i < count && left.length > 0; i++) {
		const tables = [...new Set(left.map((r) => r.table))].sort();
		const table = tables[random(tables.length)];
		const among = left.filter((r) => r.table === table);
		const gone = among[random(among.length)] as WireRecord;
		left.splice(left.indexOf(gone), 1);
		lost.push(recordKey(gone).join(" "));
	}
	return { left, lost };
}

const balancesOf = (rows: readonly WireRecord[]) =>
	Object.fromEntries(
		rows
			.filter((r) => r.table === "AssetAccount")
			.map(({ row }) => [row.id, row.balance]),
	);

/** The accounts answer, and so does the budget: the same one, unless it is lost. */
async function requireAnswers(phone: Phone, cut: Cut, what: string) {
	const answers = await Promise.all(
		["/budget/month", "/accounts", "/accounts/net-worth"].map(async (path) => {
			const res = await call(path, { headers: phone.headers });
			const text = await res.text();
			expect(res.status, `${path} after ${what}: ${text}`).toBe(200);
			return JSON.parse(text);
		}),
	);
	const book = cut.rows.find((r) => r.table === "BudgetBook")?.row.id;
	if (book) expect(answers[0]?.book?.id, what).toBe(book);
}

/** Sends the cut rows back and holds what the server stored against what was opened. */
async function turnOffWith(phone: Phone, left: WireRecord[], what: string) {
	const cut = cutLoose(left, contextOf(phone.userId));
	await stage(phone, cut.rows);
	const res = await turnOff(phone, cut.rows);
	expect(res.status, `${what}: ${await res.text()}`).toBe(200);
	const stored = await adminDb.assetAccount.findMany({
		where: { userId: phone.userId },
		select: { id: true, balance: true },
	});
	expect(
		Object.fromEntries(stored.map((a) => [a.id, a.balance.toFixed()])),
		what,
	).toEqual(balancesOf(left));
	await requireAnswers(phone, cut, what);
	return cut;
}

const SEEDS = Number(process.env.WITHOUT_LOST_SEEDS ?? 3);
const ROUNDS = 5;

describe("an account that lost rows", () => {
	it.each(Array.from({ length: SEEDS }, (_, i) => 101 + i))(
		"turns off whatever is missing, with every balance as it was (seed %i)",
		async (seed) => {
			const { ledger } = await fullAccount(seed);
			await givePicture(ledger.userId, ledger.accountIds[2] as string);
			await addKeys(ledger.userId);
			const phone = await newPhone(ledger.userId);
			// The limit on requests is per address, and the rounds make hundreds.
			Object.assign(phone.headers, ipFor(seed));
			const random = randomOf(seed);
			for (let round = 0; round < ROUNDS; round++) {
				phone.versions.clear();
				phone.head.version = 0;
				await protect(phone);
				const rows = await openVault(phone);
				// With nothing lost it is the ordinary turn-off.
				expect(cutLoose(rows, contextOf(ledger.userId))).toEqual({
					rows,
					along: {},
					madeAgain: [],
					losesBudget: false,
				});
				const { left, lost } = lose(rows, 1 + random(8), random);
				await turnOffWith(phone, left, `round ${round}, ${lost.join(", ")}`);
			}
		},
	);

	it.each<RecordModel>([
		"User",
		"BudgetBook",
		"BudgetMember",
		"BookPeriod",
		"Envelope",
		"AssetAccount",
		"Transfer",
		"Expense",
		"Category",
	])("turns off with every %s missing", async (table) => {
		const { ledger } = await fullAccount(200);
		await addKeys(ledger.userId);
		const phone = await newPhone(ledger.userId);
		const rows = await protect(phone);
		const left = rows.filter((r) => r.table !== table);
		expect(left.length).toBeLessThan(rows.length);
		await turnOffWith(phone, left, table);
	});

	it("turns off when an account's older copy shows no picture, which goes then", async () => {
		const { ledger } = await fullAccount(201);
		const accountId = ledger.accountIds[2] as string;
		await givePicture(ledger.userId, accountId);
		await addKeys(ledger.userId);
		const phone = await newPhone(ledger.userId);
		const left = (await protect(phone)).map((r) =>
			r.row.id === accountId ? { ...r, row: { ...r.row, iconKind: null } } : r,
		);
		const cut = await turnOffWith(phone, left, "an older copy");
		expect(cut.along).toEqual({ AccountPicture: 1 });
	});
});
