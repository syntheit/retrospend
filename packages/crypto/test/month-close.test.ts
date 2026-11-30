// Month close ids (src/month-close.ts) and the key they derive under. The known
// answers are in vectors/keys.vectors.json (scripts/gen-keys.mjs, which uses
// none of this code) and run through runKnownAnswerTests, so the phone checks
// them too. The id lists below come from the vectors and from
// MONTH_CLOSE_LABELS, never from a hand copy of the derivation.

import { isMonthKey } from "@retrospend/domain/envelope/month-key";
import { beforeAll, describe, expect, it } from "vitest";
import {
	CryptoError,
	fromHex,
	frozenValueId,
	frozenValueIdKey,
	ID_PATTERN,
	MONTH_CLOSE_LABELS,
	monthCloseAckId,
	monthCloseId,
	monthCloseIdKey,
	type Primitives,
	planFundBatchId,
	planFundRowId,
	toHex,
} from "../src";
import { runKnownAnswerTests } from "../src/dev";
import { CONTEXT_ACCOUNT, SUBKEY_MONTH_CLOSE_ID } from "../src/keys";
import { createWebPrimitives } from "../src/web";
import vectors from "../vectors/keys.vectors.json";

let p: Primitives;
beforeAll(async () => {
	p = await createWebPrimitives();
});

const month = vectors.monthClose;
type Case = (typeof month.ids)[number];
const ak = fromHex(month.accountKey);
const idKey = () => monthCloseIdKey(p, ak);
const code = (fn: () => unknown) => {
	try {
		fn();
	} catch (e) {
		return e instanceof CryptoError ? e.code : "other";
	}
	return "none";
};
/** The id of a vector case, through the kind its label names. */
const derive = (c: Case, key = idKey()): string => {
	const row = "envelopeId" in c && typeof c.envelopeId === "string";
	switch (c.label) {
		case MONTH_CLOSE_LABELS.close:
			return monthCloseId(p, key, c.bookId, c.month);
		case MONTH_CLOSE_LABELS.ack:
			return monthCloseAckId(p, key, c.bookId, c.month);
		case MONTH_CLOSE_LABELS.planFund:
			return row
				? planFundRowId(p, key, c.bookId, c.month, c.envelopeId as string)
				: planFundBatchId(p, key, c.bookId, c.month);
		default:
			throw new Error(
				`a vector with a label the code does not name: ${c.label}`,
			);
	}
};
const named = (name: string) => {
	const found = month.ids.find((c) => c.name === name);
	if (!found) throw new Error(`no vector named ${name}`);
	return found;
};

describe("the AK subkey", () => {
	it("is kdf id 2 in the reserved rs.ak.v1 context, and the vector matches", () => {
		expect([CONTEXT_ACCOUNT, SUBKEY_MONTH_CLOSE_ID]).toEqual(["rs.ak.v1", 2]);
		expect(toHex(idKey())).toBe(month.idKey);
		expect(toHex(p.kdfDerive(ak, 2, "rs.ak.v1"))).toBe(month.idKey);
	});

	it("is not the frozen value key, and needs a 32-byte account key", () => {
		expect(toHex(frozenValueIdKey(p, ak))).not.toBe(month.idKey);
		expect(code(() => monthCloseIdKey(p, ak.slice(1)))).toBe("invalid_input");
		expect(code(() => monthCloseIdKey(p, "x" as unknown as Uint8Array))).toBe(
			"invalid_input",
		);
	});
});

describe("the ids", () => {
	it("match the independently made vectors", () => {
		expect(runKnownAnswerTests(p)).toEqual([]);
		for (const c of month.ids) expect(derive(c)).toBe(c.id);
	});

	it("the self-test names an id the build gets wrong", () => {
		const broken: Primitives = {
			...p,
			blake2b: (m, l, k) => {
				const out = p.blake2b(m, l, k);
				out[0] = (out[0] ?? 0) ^ 1;
				return out;
			},
		};
		const failures = runKnownAnswerTests(broken);
		for (const c of month.ids) {
			expect(failures).toContain(`month close id: ${c.name}`);
		}
	});

	it("covers every label the code names, and the vectors name no other", () => {
		const labels = new Set(month.ids.map((c) => c.label));
		expect([...labels].sort()).toEqual(
			Object.values(MONTH_CLOSE_LABELS).sort(),
		);
		// A funding row and a funding batch are both in the vectors.
		expect(month.ids.some((c) => "envelopeId" in c)).toBe(true);
		expect(
			month.ids.some(
				(c) => c.label === MONTH_CLOSE_LABELS.planFund && !("envelopeId" in c),
			),
		).toBe(true);
	});

	it("are valid vault ids, the same every time", () => {
		for (const c of month.ids) {
			expect(c.id).toHaveLength(43);
			expect(ID_PATTERN.test(c.id)).toBe(true);
			expect(derive(c)).toBe(derive(c));
		}
	});

	it("are all different across the vectors, so no tuple equals another", () => {
		expect(new Set(month.ids.map((c) => c.id)).size).toBe(month.ids.length);
	});

	it("differ when only the month differs", () => {
		const a = named("a close");
		const b = named("the same book, the month before");
		expect([a.bookId, a.label]).toEqual([b.bookId, b.label]);
		expect(a.month).not.toBe(b.month);
		expect(derive(a)).not.toBe(derive(b));
		const r = named("a funding row");
		const r2 = named("the same row, the month before");
		expect(derive(r)).not.toBe(derive(r2));
	});

	it("differ when only the book differs", () => {
		const a = named("a close");
		const b = named("the same month, another book");
		expect([a.month, a.label]).toEqual([b.month, b.label]);
		expect(a.bookId).not.toBe(b.bookId);
		expect(derive(a)).not.toBe(derive(b));
		const r = named("a funding row");
		const r2 = named("the same row, another book");
		expect(derive(r)).not.toBe(derive(r2));
	});

	it("differ when only the label differs: close, ack and funding batch of one book and month", () => {
		const close = named("a close");
		const ack = named("an ack, the close's book and month");
		const batch = named("a funding batch, the close's book and month");
		for (const c of [ack, batch]) {
			expect([c.bookId, c.month]).toEqual([close.bookId, close.month]);
		}
		expect(new Set([close.label, ack.label, batch.label]).size).toBe(3);
		expect(new Set([derive(close), derive(ack), derive(batch)]).size).toBe(3);
	});

	it("differ when only the envelope differs, and a row is never its batch", () => {
		const row = named("a funding row");
		const other = named("the same row, another envelope");
		expect(derive(row)).not.toBe(derive(other));
		const batch = named("a funding batch, the close's book and month");
		expect([row.bookId, row.month, row.label]).toEqual([
			batch.bookId,
			batch.month,
			batch.label,
		]);
		expect(derive(row)).not.toBe(derive(batch));
	});

	it("do not let a book id spell the label of another kind", () => {
		const spelled = named(
			"a book id that reads as the funding label and a month",
		);
		const batch = named("a funding batch, the close's book and month");
		expect(spelled.bookId).toBe(MONTH_CLOSE_LABELS.planFund);
		expect(derive(spelled)).not.toBe(derive(batch));
		// The same text split another way: a bar in the envelope id against one in the book id.
		const left = named("a bar inside the envelope id");
		const right = named("the same text, the bar moved into the book id");
		expect(derive(left)).not.toBe(derive(right));
	});

	it("are not the frozen value id of the same texts, whatever the key", () => {
		const c = named("a close");
		const frozen = frozenValueId(p, idKey(), c.bookId, String(c.month));
		expect(frozen).not.toBe(c.id);
	});

	it("move with the account key", () => {
		const c = named("a close");
		expect(
			derive(
				c,
				monthCloseIdKey(
					p,
					ak.map((b) => b ^ 1),
				),
			),
		).not.toBe(c.id);
	});

	it("refuse a month that is not a month, an empty or over-long text and a wrong key", () => {
		const key = idKey();
		for (const bad of [0, 202613, 202600, 189912, 300001, 2026.5, Number.NaN]) {
			expect(code(() => monthCloseId(p, key, "b", bad))).toBe("invalid_input");
			expect(code(() => monthCloseAckId(p, key, "b", bad))).toBe(
				"invalid_input",
			);
			expect(code(() => planFundBatchId(p, key, "b", bad))).toBe(
				"invalid_input",
			);
			expect(code(() => planFundRowId(p, key, "b", bad, "e"))).toBe(
				"invalid_input",
			);
		}
		expect(
			code(() => monthCloseId(p, key, "b", "202611" as unknown as number)),
		).toBe("invalid_input");
		expect(code(() => monthCloseId(p, key, "", 202611))).toBe("invalid_input");
		expect(code(() => planFundRowId(p, key, "b", 202611, ""))).toBe(
			"invalid_input",
		);
		expect(
			code(() => planFundRowId(p, key, "b", 202611, "e".repeat(1025))),
		).toBe("invalid_input");
		expect(code(() => monthCloseId(p, key, "\ud800", 202611))).toBe(
			"invalid_input",
		);
		expect(code(() => monthCloseId(p, key.slice(1), "b", 202611))).toBe(
			"invalid_input",
		);
	});

	it("isMonthKey accepts the first and last month and nothing outside", () => {
		expect(isMonthKey(190001)).toBe(true);
		expect(isMonthKey(299912)).toBe(true);
		expect(isMonthKey(202611)).toBe(true);
		for (const bad of [
			190000,
			300001,
			202613,
			202600,
			20261,
			1.5,
			"202611",
			null,
		]) {
			expect(isMonthKey(bad)).toBe(false);
		}
	});
});
