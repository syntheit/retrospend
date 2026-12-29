/**
 * What a server can do to a phone, and what an honest one that was restored does
 * without meaning to (docs/roadmap/plan-content-binding.md, section 2), each with
 * what is right. What a later branch of that plan ends is marked with its letter:
 * the test is red the day it holds, and loses its mark then.
 */
import { describe, expect, it } from "vitest";
import { newPeriod } from "../../src/period";
import { headId, recordId, type WireRecordDto } from "../../src/records";
import { memoryBackend } from "../memory-vault";
import {
	type NewWorld,
	ok,
	type Phone,
	p,
	type Vault,
	type World,
} from "../world";

/** The day up to the last question; answers that question. */
type Day = (w: World) => Promise<() => void | Promise<void>>;

const edit = (w: World, title: string, amount: string) => ({
	id: w.id.lunch,
	title,
	amount,
	currency: "ARS",
	date: "2026-12-23",
});
const kinds = async (phone: Phone) =>
	(await phone.issues()).map(({ kind }) => kind);
/** What is set aside, as "edited Expense amount". */
const lossesOn = async (phone: Phone) =>
	(await phone.issues()).flatMap((issue) =>
		issue.kind === "set_aside"
			? issue.rows.map(
					({ change, table, columns }) =>
						`${change} ${table} ${(columns ?? []).join()}`,
				)
			: [issue.kind],
	);
const lunchOn = async (phone: Phone, w: World): Promise<string> =>
	phone
		.read<{ amount: string }>("expenses.get", { id: w.id.lunch })
		.then(({ amount }) => amount)
		.catch((error: Error) => error.message);
const syncs = async (phone: Phone, times = 3) => {
	for (let n = 0; n < times; n++) await phone.sync();
};
const lunchOf = (w: World) => recordId(p, w.keys, "Expense", w.id.lunch);
const choiceOn = async (phone: Phone) => {
	const issue = (await phone.issues()).find(({ kind }) => kind === "set_aside");
	if (!issue) throw new Error("Nothing is set aside");
	return issue;
};

/** The next upload is refused to the phone's face, and the server has it all the same. */
function refuseOnce(
	phone: Phone,
	keep: (batch: Parameters<Vault["writes"]>[0]) => void,
) {
	phone.faults.writes = async (batch) => {
		phone.faults.writes = undefined;
		keep(batch);
		throw Object.assign(new Error("down"), { status: 503 });
	};
}

/** A second vault, given to a phone under the cursor it knows, so no 410 tells of a restore. */
async function secondHistory(w: World) {
	const other = await memoryBackend();
	await other.restore(await w.pulled());
	const all = async () => {
		const records: WireRecordDto[] = [];
		for (let cursor: string | undefined; ; ) {
			const page = await other.vault.changes({ cursor });
			records.push(...page.records);
			cursor = page.cursor;
			if (!page.hasMore) return { records, cursor: `f${cursor}` };
		}
	};
	const show = (phone: Phone) => {
		let isTold = false;
		phone.faults.writes = other.vault.writes;
		phone.faults.changes = async ({ cursor }) => {
			if (!cursor || cursor.startsWith("f")) {
				const page = await other.vault.changes(
					cursor ? { cursor: cursor.slice(1) } : {},
				);
				return { ...page, cursor: `f${page.cursor}` };
			}
			if (isTold) return { records: [], cursor, hasMore: false };
			isTold = true;
			return { ...(await all()), hasMore: false };
		};
	};
	return { other, show };
}

/** A new phone that is given this content of Lunch in place of the vault's. */
async function givenInstead(w: World, ciphertext: string): Promise<Phone> {
	const phone = w.phone();
	phone.faults.changes = async (q) => {
		const page = await w.vault.changes(q);
		const records = page.records.map((r) =>
			r.id === lunchOf(w) ? { ...r, ciphertext } : r,
		);
		return { ...page, records };
	};
	await phone.restart();
	await syncs(phone, 2);
	return phone;
}

/** Rent of 900,000 is stored; answers the content of a try before it, which was refused and never shown. */
async function refusedRent(w: World, a: Phone): Promise<string> {
	let refused = "";
	ok(await a.do("expenses.update", edit(w, "Rent", "100")));
	refuseOnce(a, ({ writes }) => {
		const lunch = writes.find(({ id }) => id === lunchOf(w));
		refused = lunch?.ciphertext as string;
	});
	await a.sync();
	ok(await a.do("expenses.update", edit(w, "Rent", "900000")));
	await a.sync();
	return refused;
}

/** A's 900,000 is taken by a restore, and B, which never saw it, edits the same field since. C had it too. */
async function loseToB(w: World) {
	const [a, b] = await w.phones(2);
	const c = await w.fresh();
	const backup = await w.pulled();
	ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
	await syncs(a);
	await syncs(c);
	await w.restore(backup);
	await syncs(b);
	ok(await b.do("expenses.update", edit(w, "Lunch 2", "12.5")));
	await syncs(b);
	await syncs(a);
	return { a, b, c };
}

export function hostileSuite(newWorld: NewWorld) {
	const holds = (name: string, day: Day) =>
		it(name, async () => (await day(await newWorld()))());
	/** One that does not even get to its question is no proof of the fault, so it is red too. */
	const endsWith = (branch: "A" | "B" | "C", name: string, day: Day) =>
		it.fails(`${name} (ends with branch ${branch})`, async () => {
			const ask = await day(await newWorld()).catch((error: Error) => {
				console.error(name, error);
				return null;
			});
			await ask?.();
		});

	describe("another content of a record", () => {
		endsWith("C", "A: a refused upload under the honest head", async (w) => {
			const [a] = await w.phones(1);
			const refused = await refusedRent(w, a);
			const phone = await givenInstead(w, refused);
			expect(refused).toBeTruthy();
			return async () => expect(await kinds(phone)).toContain("withheld");
		});
		endsWith(
			"C",
			"B: one of an earlier period, same id and version",
			async (w) => {
				await w.upload();
				const old = (await w.pulled()).find((r) => r.id === lunchOf(w));
				await w.restore([]);
				await w.upload(
					w.rows.map((r) =>
						r.row.id === w.id.lunch
							? { ...r, row: { ...r.row, amount: "900000" } }
							: r,
					) as typeof w.rows,
					newPeriod(p),
				);
				const phone = await givenInstead(w, old?.ciphertext as string);
				expect(await lunchOn(await w.fresh(), w)).toBe("900000");
				return async () => expect(await kinds(phone)).toContain("altered");
			},
		);
		endsWith(
			"C",
			"Y3: the head is hidden and a row swapped: nothing is made again before the person says so",
			async (w) => {
				const [a, b] = await w.phones(2);
				const refused = await refusedRent(w, a);
				const head = headId(p, w.keys);
				const wires = (await w.pulled()).filter(({ id }) => id !== head);
				await w.restore(
					wires.map((r) =>
						r.id === lunchOf(w) ? { ...r, ciphertext: refused } : r,
					),
				);
				await syncs(b);
				const isMade = (await w.pulled()).some(({ id }) => id === head);
				return async () => {
					expect(isMade).toBe(false);
					expect(await kinds(b)).toContain("withheld");
				};
			},
		);
	});

	describe("two histories", () => {
		for (const how of ["another field", "the same field", "deleted"] as const)
			endsWith(
				"C",
				`C1: one shown to a phone of the other (${how})`,
				async (w) => {
					const [a, b] = await w.phones(2);
					const { show } = await secondHistory(w);
					ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
					await a.sync();
					show(b);
					await b.sync();
					for (const n of [1, 2, 3]) {
						const amount = how === "the same field" ? `${n}` : "12.5";
						ok(
							how === "deleted" && n === 3
								? await b.do("expenses.delete", { params: { id: w.id.lunch } })
								: await b.do("expenses.update", edit(w, `Lunch ${n}`, amount)),
						);
						await b.sync();
					}
					show(a);
					await syncs(a, 2);
					expect(await lunchOn(a, w)).not.toBe("900000");
					return async () => expect(await kinds(a)).toContain("set_aside");
				},
			);

		for (const how of ["refused", "no answer", "killed"] as const)
			holds(
				`D: a try that the phone was not told is stored (${how}) goes to the other one, which is turned off: its number says nothing of the next upload`,
				async (w) => {
					const [a, b] = await w.phones(2);
					const { other, show } = await secondHistory(w);
					ok(await a.do("expenses.update", edit(w, "Lunch", "5")));
					a.faults.writes = async (batch) => {
						a.faults.writes = undefined;
						await other.vault.writes(batch);
						if (how === "killed") a.faults.crashIn = 0;
						const status = how === "refused" ? { status: 503 } : {};
						throw Object.assign(new Error("down"), status);
					};
					await a.sync().catch(() => undefined);
					if (how === "killed") await a.restart();
					ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
					await a.sync();
					show(b);
					await syncs(b, 2);
					expect([await lunchOn(a, w), await lunchOn(b, w)]).toEqual([
						"900000",
						"5",
					]);
					const receipt = await b.store.period.receiptFor();
					expect(receipt).not.toBeNull();
					return async () =>
						expect(
							await a.store.period.read(receipt ? [receipt] : []),
						).not.toBe("whole");
				},
			);
		endsWith(
			"A",
			"Y2: a phone put back to its own backup vouches for nothing it forgot",
			async (w) => {
				const [a, c] = await w.phones(2);
				ok(await a.do("expenses.update", edit(w, "Lunch", "4")));
				await a.sync();
				await c.sync();
				const backup = await a.actions.entries("");
				const { show } = await secondHistory(w);
				ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
				await a.sync();
				await c.sync();
				for (const [key] of await a.actions.entries(""))
					await a.actions.delete(key);
				for (const [key, value] of backup) await a.actions.set(key, value);
				show(a);
				await a.wipeCache();
				await a.sync();
				ok(await a.do("categories.update", { id: w.id.red, name: "Rojo" }));
				await a.sync();
				expect(await lunchOn(c, w)).toBe("900000");
				const receipt = await a.store.period.receiptFor();
				expect(receipt).not.toBeNull();
				return async () =>
					expect(await c.store.period.read(receipt ? [receipt] : [])).not.toBe(
						"whole",
					);
			},
		);
		endsWith(
			"B",
			"Y1: two turn-ons end at one head version, and a commit tells them apart",
			async (w) => {
				const first = await w.upload(w.rows, newPeriod(p));
				await w.restore([]);
				const second = await w.upload(w.rows, newPeriod(p));
				return () => expect(second.head).not.toEqual(first.head);
			},
		);
	});

	describe("an honest server that was restored", () => {
		for (const how of ["the same field", "deleted"] as const)
			endsWith(
				"C",
				`E: another phone wrote first (${how}): the lost edit is listed`,
				async (w) => {
					const [a, b] = await w.phones(2);
					const backup = await w.pulled();
					ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
					await a.sync();
					await w.restore(backup);
					await b.sync();
					for (const n of [1, 2]) {
						ok(
							how === "deleted" && n === 2
								? await b.do("expenses.delete", { params: { id: w.id.lunch } })
								: await b.do("expenses.update", edit(w, "Lunch", `${n}`)),
						);
						await b.sync();
					}
					await a.sync();
					expect(await lunchOn(a, w)).not.toBe("900000");
					return async () => expect(await kinds(a)).toContain("set_aside");
				},
			);
		endsWith(
			"C",
			"T3: the same after the newer edit was damaged and went back whole",
			async (w) => {
				const [a, b] = await w.phones(2);
				const backup = await w.pulled();
				ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
				await syncs(a);
				await w.restore(backup);
				await syncs(b);
				for (const n of ["1", "2"]) {
					ok(await b.do("expenses.update", edit(w, "Lunch", n)));
					await syncs(b);
				}
				await w.backend.damage(lunchOf(w));
				await syncs(b);
				ok(await b.do("expenses.update", edit(w, "Lunch", "3")));
				await syncs(b);
				await syncs(a);
				expect(await lunchOn(a, w)).toBe("3");
				return async () => expect(await kinds(a)).toContain("set_aside");
			},
		);
		endsWith(
			"C",
			"a loss that was kept and taken back is asked about on every phone that had it",
			async (w) => {
				const { a, c } = await loseToB(w);
				const choice = await choiceOn(a);
				const { undo } = ok<{ undo: string }>(await a.retry(choice.id));
				await syncs(a);
				const back = w.action("x", { token: undo });
				ok(await a.store.write({ ...back, route: ["sync", "undo"] }));
				await syncs(a);
				await syncs(c);
				expect(await lossesOn(a)).toEqual(["edited Expense amount"]);
				return async () =>
					expect(await lossesOn(c)).toEqual(["edited Expense amount"]);
			},
		);
		endsWith(
			"C",
			"another field that was changed on a busy account is listed",
			async (w) => {
				const [a, b] = await w.phones(2);
				const backup = await w.pulled();
				ok(await a.do("accounts.update", { id: w.id.cash, name: "Wallet" }));
				await syncs(a);
				await w.restore(backup);
				await syncs(b);
				ok(await b.do("accounts.update", { id: w.id.cash, name: "Purse" }));
				for (let n = 0; n < 5; n++) {
					ok(
						await b.do("expenses.create", {
							title: `x${n}`,
							amount: "1",
							currency: "ARS",
							date: "2026-12-24",
							accountId: w.id.cash,
						}),
					);
					await b.sync();
				}
				await syncs(a);
				return async () =>
					expect(await lossesOn(a)).toContain("edited AssetAccount name");
			},
		);
	});

	// T2: the person's word is said once, and holds on every phone.
	describe("a loss that was decided on", () => {
		for (const word of ["keep", "discard"] as const)
			for (const isListed of [true, false]) {
				const name = `T2: ${word}, then edited, on a phone that ${isListed ? "had listed it too" : "slept"}`;
				const day: Day = async (w) => {
					const { a, c } = await loseToB(w);
					if (isListed) await syncs(c);
					const { id } = await choiceOn(a);
					if (word === "keep") ok(await a.retry(id));
					else await a.discard(id);
					await syncs(a);
					ok(await a.do("expenses.update", edit(w, "Lunch 2", "950000")));
					await syncs(a);
					await syncs(c);
					expect(await lunchOn(c, w)).toBe("950000");
					return async () => expect(await lossesOn(c)).toEqual([]);
				};
				if (isListed) endsWith("C", name, day);
				else holds(name, day);
			}
	});

	describe("a damaged record that went back whole is no loss", () => {
		for (const how of [{}, { raised: true }] as const)
			holds(
				`T1: then an ordinary edit, on a phone that slept ${JSON.stringify(how)}`,
				async (w) => {
					const [a, b] = await w.phones(2);
					ok(await b.do("expenses.update", edit(w, "Lunch", "900")));
					await syncs(b);
					await syncs(a);
					await w.backend.damage(lunchOf(w), how);
					await syncs(b);
					ok(await b.do("expenses.update", edit(w, "Lunch", "950")));
					await syncs(b);
					await syncs(a);
					return async () => {
						expect(await lunchOn(a, w)).toBe("950");
						expect([await kinds(a), await kinds(b)]).toEqual([[], []]);
					};
				},
			);
	});

	holds(
		"an older vault, the newer one and the older again: each loss is listed on both phones, and goes when it is back",
		async (w) => {
			const [a, b] = await w.phones(2);
			const old = await w.pulled();
			ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
			await syncs(a);
			await syncs(b);
			const newer = await w.pulled();
			const said: string[][] = [];
			for (const wires of [old, newer, old, newer]) {
				await w.restore(wires);
				for (const phone of [a, b]) {
					await syncs(phone);
					said.push(await lossesOn(phone));
				}
			}
			const lost = ["edited Expense amount"];
			return async () => {
				expect(said).toEqual([lost, lost, [], [], lost, lost, [], []]);
				expect(await lunchOn(a, w)).toBe("900000");
			};
		},
	);
}
