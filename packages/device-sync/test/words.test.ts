/**
 * What a record says beside its content (src/records.ts, `Words`), what a reader
 * takes for it, and which versions the next one names (src/sealing.ts). The bytes
 * are held to vault-format.test.ts, the prints to the crypto package's vectors.
 */
import {
	decodeSealed,
	encodeSealed,
	type Json,
	openRecord,
	RECORD_SCHEMA_VERSION,
	recordPrint,
	rowIdKey,
	sealRecord,
	setSumKey,
	VAULT_ENTITIES,
} from "@retrospend/crypto";
import { describe, expect, it } from "vitest";
import type { Held } from "../src/held";
import { fits, planned } from "../src/plan";
import {
	headId,
	openWire,
	type Payload,
	recordId,
	sealHead,
	sealWrite,
	WIDEST,
	type Words,
} from "../src/records";
import {
	copyOf,
	hasSeen,
	mergedSeen,
	NO_SEALING,
	seenAfter,
} from "../src/sealing";
import type { Keys } from "../src/types";
import { p } from "./world";

const key = {
	keyId: new Uint8Array(16).fill(7),
	key: new Uint8Array(32).fill(9),
};
const account = new Uint8Array(32).fill(3);
const keys: Keys = {
	userId: "u",
	sealWith: key,
	find: () => key.key,
	idKey: rowIdKey(p, account),
	sumKey: setSumKey(p, account),
};
const ID = recordId(p, keys, "Expense", "e");
const row: Payload = { table: "Expense", row: { id: "e", title: "Tea" } };
const era = "AAAAAAAAAAA";
const PAIR = "3:AAAAAAAA";
/** The record as the server gives it, sealed with whatever it says. */
const wire = (record: Payload, schema = RECORD_SCHEMA_VERSION, id = ID) => {
	const kind = id === ID ? VAULT_ENTITIES.row : VAULT_ENTITIES.head;
	const place = { userId: "u", recordId: id, version: 4, ...kind };
	const bytes = sealRecord(p, key, place, schema, record);
	const ciphertext = encodeSealed(bytes);
	return { id, ...kind, version: 4, ciphertext, deletedAt: null };
};
const read = (record: Payload, schema?: number, id?: string) =>
	openWire(p, keys, wire(record, schema, id));
const NEWER = { bad: "unreadable", why: "newer_app" };

describe("a reader", () => {
	it("takes both words out of the payload, and leaves a later app's notes in it", () => {
		const about = { later: ["app"] };
		expect(read({ ...row, era, seen: [PAIR], about })).toEqual({
			payload: { ...row, about },
			seen: [PAIR],
		});
		expect(read({ ...row, era })).toEqual({ payload: row, seen: [] });
		const gone: Payload = { deleted: true, givenUp: true };
		expect(read({ ...gone, era, seen: [PAIR] })).toEqual({
			payload: gone,
			seen: [PAIR],
		});
	});

	it("asks of the versions their form alone: not their order, nor whether one is there twice", () => {
		const most = Array.from({ length: 32 }, () => PAIR);
		for (const seen of [
			["1:-_-_-_-_", "9:AAAAAAAA", "2:zzzzzzzz"],
			most,
			[`${Number.MAX_SAFE_INTEGER}:AAAAAAAA`],
		])
			expect(read({ ...row, era, seen }), String(seen)).toMatchObject({ seen });
	});

	it.each<[string, Payload]>([
		["no versions in a list", { seen: [] }],
		["more than 32", { seen: Array.from({ length: 33 }, () => PAIR) }],
		["versions that are no list", { seen: PAIR }],
		["version 0", { seen: ["0:AAAAAAAA"] }],
		["a version with a zero before it", { seen: ["03:AAAAAAAA"] }],
		["a negative one", { seen: ["-1:AAAAAAAA"] }],
		["one no number holds", { seen: ["9007199254740993:AAAAAAAA"] }],
		["a print that is too short", { seen: ["3:AAAAAAA"] }],
		["one that is too long", { seen: ["3:AAAAAAAAA"] }],
		["one with a sign of its own", { seen: ["3:AAAAAAA="] }],
		["a pair that is no text", { seen: [3] }],
		["notes that are a list", { about: ["x"] }],
		["notes that are a text", { about: "x" }],
		["notes that are nothing", { about: null }],
		["notes of more than 512 characters", { about: { x: "x".repeat(505) } }],
		["a label that is too short", { era: "AAAAAAAAAA" }],
		["a label no 8 bytes make", { era: "AAAAAAAAAAB" }],
		["a label that is no text", { era: 7 }],
	])("%s: a newer app's, and never damage", (_, words) => {
		expect(read({ ...row, era, ...words })).toEqual(NEWER);
		const gone: Payload = { deleted: true, givenUp: true };
		expect(read({ ...gone, era, ...words })).toEqual(NEWER);
	});

	it("a record without a label is of a form it does not know either; notes of 512 characters are fine", () => {
		expect(read(row)).toEqual(NEWER);
		const about = { x: "x".repeat(504) };
		expect(read({ ...row, era, about })).toMatchObject({ payload: { about } });
	});

	it("an earlier schema is never read, a later one is a newer app's, of a record and of a head", () => {
		const head = headId(p, keys);
		for (const [record, id] of [
			[{ ...row, era }, ID],
			[{ sum: "x" }, head],
		] as const) {
			expect(read(record, 2, id)).toHaveProperty("payload");
			for (const schema of [0, 1])
				expect(read(record, schema, id)).toEqual({ bad: "altered" });
			expect(read(record, 3, id)).toEqual(NEWER);
		}
	});

	it("a head says none of the three, and whatever else is in it is kept", () => {
		const said = { phones: {}, seen: "x", tomorrow: 1 };
		expect(read(said, 2, headId(p, keys))).toEqual({
			payload: said,
			seen: [],
		});
	});
});

describe("a writer", () => {
	const seals = (payload: Payload, words: Partial<Words> = {}) => {
		const all = { era, seen: [], ...words };
		const { ciphertext } = sealWrite(p, keys, ID, 3, payload, all);
		const place = { userId: "u", recordId: ID, version: 4 };
		return openRecord(
			p,
			keys.find,
			{ ...place, ...VAULT_ENTITIES.row },
			decodeSealed(ciphertext ?? ""),
		);
	};

	it("seals the words beside the payload, the list only when it names something", () => {
		expect(seals(row)).toEqual({ schemaVersion: 2, record: { ...row, era } });
		expect(seals(row, { seen: [PAIR] }).record).toEqual({
			...row,
			era,
			seen: [PAIR],
		});
	});

	it("throws on what no reader would take, before anything is sealed", () => {
		const cases: [Payload, Partial<Words>][] = [
			[row, { era: "" }],
			[row, { seen: ["0:AAAAAAAA"] }],
			[row, { seen: Array.from({ length: 33 }, () => PAIR) }],
			[{ ...row, about: ["x"] }, {}],
			[{ ...row, about: { x: "x".repeat(505) } }, {}],
			// A payload that carries them itself would hide what the words say.
			[{ ...row, era }, {}],
			[{ ...row, seen: [PAIR] }, {}],
		];
		for (const [payload, words] of cases)
			expect(() => seals(payload, words), JSON.stringify(words)).toThrow();
	});

	it("throws on every record that a reader refuses, whoever asks for it", () => {
		const cases: Payload[] = [
			{ table: "Tomorrow", row: { id: "e" } },
			{ table: "Expense" },
			{ table: "Expense", row: { id: "another" } },
			{ table: "Expense", id: "another", deleted: true },
			{ table: "Category", id: "e", deleted: true },
		];
		for (const payload of cases) {
			const name = JSON.stringify(payload);
			expect(read({ ...payload, era }), name).toHaveProperty("bad");
			expect(() => seals(payload), name).toThrow();
		}
		// A record that is given up can't say which row it was.
		const gone: Payload = { deleted: true, givenUp: true };
		expect(seals(gone).record).toEqual({ ...gone, era });
	});

	it("nests a payload at most 31 deep below its own level: that seals, reads and prints", () => {
		const deep = (levels: number): Payload => {
			let value: Json = 1;
			for (let n = 0; n < levels; n++) value = [value];
			return { ...row, x: value };
		};
		const most = deep(30);
		expect(seals(most).record).toEqual({ ...most, era });
		expect(read({ ...most, era })).toMatchObject({ payload: most });
		expect(recordPrint(p, most)).toHaveLength(8);
		expect(() => recordPrint(p, deep(31))).toThrow();
	});

	it("plans a record with all it may come to say, so an upload is never larger than was planned", () => {
		const size = (words: Words) =>
			decodeSealed(sealWrite(p, keys, ID, 3, row, words).ciphertext ?? "")
				.length;
		const { bytes } = planned(row);
		expect(size(WIDEST)).toBe(bytes);
		expect(size({ era, seen: [] })).toBeLessThan(bytes);
		expect(WIDEST.seen).toHaveLength(32);
		// The highest version the server takes.
		expect(WIDEST.seen[0]?.split(":")[0]).toBe(String(2 ** 31 - 1));
		// As many as an upload holds, whatever each of them says.
		const one = planned(row);
		const many = Array.from({ length: 9999 }, (_, n) => [`${n}`, one] as const);
		expect(fits({ writes: new Map(many), undo: new Map() }, 1)).toBe(true);
	});

	it("a head goes without words", () => {
		const { ciphertext, id } = sealHead(p, keys, 3, { sum: "x" });
		const place = { userId: "u", recordId: id, version: 4 };
		expect(
			openRecord(
				p,
				keys.find,
				{ ...place, ...VAULT_ENTITIES.head },
				decodeSealed(ciphertext ?? ""),
			),
		).toEqual({ schemaVersion: 2, record: { sum: "x" } });
	});
});

describe("the versions the next one names", () => {
	const pairs = (from: number, to: number, print = "A") =>
		Array.from(
			{ length: from - to + 1 },
			(_, n) => `${from - n}:${print.repeat(8)}`,
		);
	const versions = (list: readonly string[]) =>
		list.map((pair) => Number(pair.split(":")[0]));

	it("the newest first, by version, whichever list they are from, and none twice", () => {
		const both = [...pairs(3, 1), ...pairs(5, 2, "B"), ...pairs(3, 1)];
		expect(mergedSeen(both, 9)).toEqual([
			"5:BBBBBBBB",
			"4:BBBBBBBB",
			// Two contents of one version stay both: that is what two histories look like.
			"3:AAAAAAAA",
			"3:BBBBBBBB",
			"2:AAAAAAAA",
			"2:BBBBBBBB",
			"1:AAAAAAAA",
		]);
		expect(mergedSeen([], 1)).toEqual([]);
	});

	it("of one line the 32 newest", () => {
		expect(versions(mergedSeen(pairs(40, 1), 41))).toEqual(
			versions(pairs(40, 9)),
		);
	});

	it("no version is named by half: one whose contents do not all fit is left out", () => {
		// Two histories of 40 versions, and one more on top.
		const two = Array.from({ length: 40 }, (_, n) => 40 - n).flatMap((v) => [
			`${v}:AAAAAAAA`,
			`${v}:BBBBBBBB`,
		]);
		const list = mergedSeen(["45:CCCCCCCC", ...two], 46);
		expect(list).toHaveLength(31);
		expect(list.slice(-2)).toEqual(["26:AAAAAAAA", "26:BBBBBBBB"]);
		// The same at the end of what the other line gets, and its place goes to this one.
		const both = mergedSeen(["45:CCCCCCCC", ...two], 21);
		expect(both.filter((pair) => Number(pair.split(":")[0]) >= 21)).toEqual([
			"45:CCCCCCCC",
			...two.slice(0, 14),
		]);
		expect(both).toHaveLength(31);
		expect(both.at(-1)).toBe("13:BBBBBBBB");
	});

	it("numbers at or above the one that is written are of another line: they get 16 places, or what this one leaves free", () => {
		// A restore to version 1 lost 2 to 41, and what was lost is kept.
		const lost = mergedSeen([...pairs(41, 2), ...pairs(1, 1, "B")], 2);
		expect(versions(lost)).toEqual([...versions(pairs(41, 11)), 1]);
		// Many of both: half each, the newest of either.
		const half = versions(mergedSeen([...pairs(99, 21), ...pairs(20, 1)], 21));
		expect(half).toEqual([
			...versions(pairs(99, 84)),
			...versions(pairs(20, 5)),
		]);
		// The very number that is written is of the other one too.
		expect(versions(mergedSeen([...pairs(60, 21)], 21))).toEqual(
			versions(pairs(60, 29)),
		);
		expect(mergedSeen(pairs(21, 20), 21)).toEqual(pairs(21, 20));
		const few = [...pairs(23, 21), ...pairs(20, 1), ...pairs(40, 30, "B")];
		expect(mergedSeen(few, 21)).toHaveLength(32);
		// Written later, it stays among them for as long as there is room.
		let list = lost;
		for (let at = 3; at <= 17; at++) {
			list = mergedSeen([`${at - 1}:CCCCCCCC`, ...list], at);
			expect(list.length).toBeLessThanOrEqual(32);
			expect(list).toContain("1:BBBBBBBB");
			expect(list).toContain(`${at - 1}:CCCCCCCC`);
		}
	});

	const held = (more: Partial<Held>): Held => ({
		...{ v: 4, s: 4, p: row, own: null },
		seal: { name: "S", seen: ["2:AAAAAAAA"] },
		...more,
	});
	const pair = (version: number, payload: Payload) =>
		`${version}:${recordPrint(p, payload)}`;

	it("the version the content is made from, with that one's list", () => {
		expect(seenAfter(p, undefined)).toEqual([]);
		expect(seenAfter(p, held({}))).toEqual([pair(4, row), "2:AAAAAAAA"]);
		// A change of what the server has: from that, not from what it comes to.
		const now: Payload = { ...row, times: { row: "later" } };
		const change = held({ p: now, theirs: row, fix: "rewrite" });
		expect(seenAfter(p, change)).toEqual([pair(4, row), "2:AAAAAAAA"]);
	});

	it("this phone's own when a copy goes back, and nothing of what that goes over", () => {
		const own = { name: "O", seen: ["3:BBBBBBBB", "1:AAAAAAAA"] };
		const back = held({ v: 3, own, theirs: { ...row, x: 1 }, fix: "put_back" });
		expect(seenAfter(p, back)).toEqual(own.seen);
		// Given up, it is made from nothing.
		expect(
			seenAfter(p, held({ v: 0, p: null, bad: "altered", fix: "give_up" })),
		).toEqual([]);
		// Kept from a vault this phone left: that one's list, as it is.
		const waits = held({ v: 0, s: 0, seal: NO_SEALING, own });
		expect(copyOf(p, waits)).toBe(own);
	});

	it("is of the content alone: the marks, the question and the notes change no print", () => {
		const more: Record<string, Json> = {
			...{ mended: { from: 1, at: 4 }, check: true, checked: "x" },
			about: { later: "app" },
		};
		expect(seenAfter(p, held({ p: { ...row, ...more } }))).toEqual(
			seenAfter(p, held({})),
		);
	});
});

describe("whether a writer had seen what this phone had", () => {
	const as = (text: string) =>
		text
			.split(" ")
			.map((pair) => `${pair.slice(0, -1)}:${pair.slice(-1).repeat(8)}`);
	const mine = as("3C 2B 1A");
	const cases: [string, string, boolean | null][] = [
		["it is in the list", "4D 3C 2B 1A", true],
		["the same content under another number", "4C 2B 1A", true],
		["an older content of mine under a later number", "4B 2B 1A", false],
		["the same with an edit on top", "5D 4B 2B 1A", false],
		["another content at the newest number both name", "3X 2B 1A", false],
		["two histories from the start", "9X 3X 2X 1X", false],
		["the vault went back, and nobody wrote", "2B 1A", null],
		["two histories in it, one of them mine", "4D 3X 3C 2B 1A", true],
		["the older content is under its own number", "5E 2B 1A", null],
		["no version in common", "9X 8X", null],
		["nothing", "", null],
	];
	it("by the lists alone", () => {
		for (const [name, theirs, is] of cases)
			expect(hasSeen(theirs ? as(theirs) : [], mine), name).toBe(is);
		expect(hasSeen(as("4B 2B 1A"), [])).toBeNull();
	});

	it("a list that ends above my version may have lost it, so an old content in it says nothing", () => {
		// All of 1 to 3 was cut from it. What is in the place of 4 went back from 2.
		expect(hasSeen(as("6E 5D 4B"), mine)).toBeNull();
		expect(hasSeen(as("6E 5D 4B 2B"), mine)).toBe(false);
	});
});
