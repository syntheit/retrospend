/**
 * Holds the server's copies equal to the domain's close rules (PR1 of
 * docs/roadmap/slice-device-month-close.md): the contract's summary and
 * recalculation types against the domain's structural ones, the stored print
 * digest against the pure one a device runs, and the summary the domain
 * writes against the contract schema that reads it back.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MARK_COLLAPSE_AT } from "@retrospend/domain/envelope/close-revise";
import {
	computeBook,
	type EngineInput,
} from "@retrospend/domain/envelope/engine";
import {
	closeSummary,
	type Recalc as DomainRecalc,
	type MonthCloseSummary as DomainSummary,
} from "@retrospend/domain/envelope/month-close";
import { sha256Base64url } from "@retrospend/domain/sha256";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
	type MonthCloseSummary,
	monthCloseSummarySchema,
} from "~/lib/schemas/envelope";
import { sha256 } from "./checkpoint";
import type { Recalc } from "./close-rows";

describe("the domain's close types and the contract's", () => {
	it("the summary type is the contract's, both ways", () => {
		expectTypeOf<DomainSummary>().toEqualTypeOf<MonthCloseSummary>();
		expectTypeOf<DomainSummary>().toExtend<MonthCloseSummary>();
		expectTypeOf<MonthCloseSummary>().toExtend<DomainSummary>();
	});

	it("the recalculation type is the stored schema's, both ways", () => {
		expectTypeOf<DomainRecalc>().toEqualTypeOf<Recalc>();
	});
});

describe("the print digest", () => {
	it.each([
		"",
		"a|e1|SHARE|-500|c1|env|0",
		"s|ev|0|500|env|friend|ARS\ns|ev2|1|-100||friend|ARS",
		"é € 漢字 \u{1F4A9}",
		"x".repeat(1000),
		"lone \ud800 high, \udc00 low",
	])("the server's node:crypto sha256 equals the domain's for %j", (text) => {
		expect(sha256(text)).toBe(sha256Base64url(text));
	});
});

describe("the summary the domain writes", () => {
	it("parses back through the contract schema", () => {
		const input: EngineInput = {
			startMonth: 202610,
			currentMonth: 202611,
			envelopes: [
				{
					id: "food",
					kind: "MONTHLY",
					leftoverRule: "CARRY",
					sweepToId: null,
					categoryIds: ["c-food"],
				},
			],
			defaultEnvelopeId: "food",
			activity: [],
			moneyIn: [],
			movements: [],
			splits: [],
		};
		const state = computeBook(input);
		const s = closeSummary({
			input,
			state,
			month: 202610,
			currency: "ARS",
			events: [],
		});
		expect(monthCloseSummarySchema.parse(s)).toEqual(s);
		expect(s.links).toEqual({ "c-food": "food" });
	});
});

describe("the mark collapse limit", () => {
	it("the domain's limit is the one budget_dirty_add collapses at, read from the migrations", () => {
		const dir = join(process.cwd(), "prisma/migrations");
		const definers = readdirSync(dir)
			.map((d) => join(dir, d, "migration.sql"))
			.flatMap((f) => {
				try {
					return [readFileSync(f, "utf8")];
				} catch {
					return [];
				}
			})
			.filter((sql) => /FUNCTION\s+budget_dirty_add\b/.test(sql));
		expect(definers).toHaveLength(1);
		const limit = /IF\s+n\s*>=\s*(\d+)\s+THEN/.exec(definers[0] ?? "");
		expect(Number(limit?.[1])).toBe(MARK_COLLAPSE_AT);
	});
});
