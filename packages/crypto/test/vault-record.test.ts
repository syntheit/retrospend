// What a record says beside its content, and the sum over the sealings, against
// answers that no code of ours made (scripts/gen-vault.mjs).
import { beforeAll, describe, expect, it } from "vitest";
import {
	fromBase64Url,
	fromHex,
	NOT_CONTENT,
	type Primitives,
	periodLabel,
	recordPrint,
	recordTerm,
	sealTerm,
	toHex,
} from "../src";
import { createWebPrimitives } from "../src/web";
import vectors from "../vectors/vault.vectors.json";

let p: Primitives;
beforeAll(async () => {
	p = await createWebPrimitives();
});
const sumKey = fromHex(vectors.sumKey);
const refused = expect.objectContaining({ code: "invalid_input" });

describe("the term of a sealing", () => {
	it("is the one that was worked out without this code, also for a record without a nonce", () => {
		for (const { id, seal, term } of vectors.sealTerms)
			expect(toHex(sealTerm(p, sumKey, id, seal)), seal).toBe(term);
		expect(vectors.sealTerms.map(({ seal }) => seal.length)).toEqual([32, 0]);
	});

	it("tells the record, the sealing and the other sum's terms apart, and takes nothing else for a name", () => {
		const [one, none] = vectors.sealTerms.map(({ seal }) => seal) as [
			string,
			string,
		];
		const terms = [
			sealTerm(p, sumKey, "a", one),
			sealTerm(p, sumKey, "b", one),
			sealTerm(p, sumKey, "a", `${one.slice(1)}A`),
			sealTerm(p, sumKey, "a", none),
			recordTerm(p, sumKey, "a", 1),
		].map(toHex);
		expect(new Set(terms).size).toBe(terms.length);
		for (const bad of ["1", one.slice(1), `${one}A`, `${one.slice(1)}+`])
			expect(() => sealTerm(p, sumKey, "a", bad), bad).toThrow(refused);
		expect(() => sealTerm(p, sumKey, "", one)).toThrow(refused);
	});
});

it("the label of a period is 8 bytes of a hash under its secret", () => {
	const period = fromBase64Url(vectors.records.head.payload.period);
	expect(periodLabel(p, period as Uint8Array)).toBe(vectors.era);
	expect(vectors.era).toMatch(/^[A-Za-z0-9_-]{11}$/);
	expect(periodLabel(p, new Uint8Array(32))).not.toBe(vectors.era);
	expect(() => periodLabel(p, new Uint8Array(31))).toThrow(refused);
});

describe("the print of a content", () => {
	it("is the one that was worked out without this code", () => {
		expect(vectors.prints.length).toBeGreaterThan(5);
		for (const { what, payload, print } of vectors.prints)
			expect(recordPrint(p, payload as never), what).toBe(print);
	});

	it("leaves out six names and no other: the list is a part of the schema", () => {
		expect([...NOT_CONTENT]).toEqual(vectors.notContent);
		const [plain, withAll, ...others] = vectors.prints.map((x) => x.print);
		expect(withAll).toBe(plain);
		expect(new Set([plain, ...others]).size).toBe(others.length + 1);
	});
});
