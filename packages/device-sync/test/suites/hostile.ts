/**
 * What a server can do to a phone, and what an honest one that was restored does
 * without meaning to (docs/roadmap/plan-content-binding.md, section 2), each with
 * what is right. All of it was once a loss without a word.
 */
import { describe, expect, it } from "vitest";
import { countUnsent, countWaiting } from "../../src/action-log";
import { newPeriod } from "../../src/period";
import {
	headId,
	openWire,
	type Payload,
	recordId,
	sealOf,
	type WireRecordDto,
	withWords,
} from "../../src/records";
import { pairOf } from "../../src/sealing";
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
	describe("another content of a record", () => {
		holds("A: a refused upload under the honest head", async (w) => {
			const [a] = await w.phones(1);
			const refused = await refusedRent(w, a);
			const phone = await givenInstead(w, refused);
			expect(refused).toBeTruthy();
			return async () => expect(await kinds(phone)).toContain("withheld");
		});
		holds("B: one of an earlier period, same id and version", async (w) => {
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
		});
		holds(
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

	/**
	 * Lunch is 12.5, then 500, then 900,000. A server damages records and gives
	 * them under the nonces it likes, so that somebody puts an older copy back.
	 */
	describe("a name or a number that only the server gave", () => {
		const nonceOf = (text: string) =>
			Buffer.from(text, "base64url").subarray(18, 42);
		const NOBODYS = Buffer.alloc(24, 7);
		const wireOf = async (w: World, id: string) =>
			(await w.pulled()).find((r) => r.id === id) as WireRecordDto;
		/** From here on the phones get garbage for a record, under this nonce or the one it has. */
		function liar(w: World, phones: readonly Phone[]) {
			const lies = new Map<string, string>();
			for (const phone of phones)
				phone.faults.changes = async (q) => {
					const page = await w.vault.changes(q);
					const records = page.records.map((r) => ({
						...r,
						ciphertext: lies.get(r.ciphertext ?? "") ?? r.ciphertext,
					}));
					return { ...page, records };
				};
			return async (id: string, nonce?: Buffer) => {
				const bytes = Buffer.from(
					(await wireOf(w, id)).ciphertext ?? "",
					"base64url",
				);
				nonce?.copy(bytes, 18);
				bytes[bytes.length - 1] = 255 - (bytes.at(-1) as number);
				// The feed gives it once more.
				await w.backend.damage(id);
				const now = await wireOf(w, id);
				lies.set(now.ciphertext ?? "", bytes.toString("base64url"));
			};
		}
		/** A has the first Lunch, or the second too; B the second one, and C all three. */
		async function three(w: World, { isLater = false } = {}) {
			const [a, b] = await w.phones(2);
			const c = await w.fresh();
			ok(await b.do("expenses.update", edit(w, "Lunch", "500")));
			await b.sync();
			if (isLater) await a.sync();
			const second = nonceOf((await wireOf(w, lunchOf(w))).ciphertext ?? "");
			await c.sync();
			ok(await c.do("expenses.update", edit(w, "Lunch", "900000")));
			await syncs(c, 2);
			return { a, b, c, second };
		}
		/** What C typed is there for it, or it is told; and nobody says that nothing is missing. */
		async function requireKept(w: World, c: Phone, others: readonly Phone[]) {
			const isShown = (await lunchOn(c, w)) === "900000";
			if (!isShown)
				expect(await kinds(c)).toEqual(
					expect.arrayContaining([
						expect.stringMatching(/^(set_aside|forked|older)$/),
					]),
				);
			for (const phone of isShown ? [] : others)
				expect(await phone.store.period.receiptFor()).toBeNull();
		}
		const mendedNow = async (w: World) => {
			const opened = openWire(p, w.keys, await wireOf(w, lunchOf(w)));
			return "payload" in opened ? opened.payload.mended : undefined;
		};

		holds(
			"an old nonce on a copy that went back does not close its gap: no tap, two repairs",
			async (w) => {
				const { a, b, c, second } = await three(w);
				const third = nonceOf((await wireOf(w, lunchOf(w))).ciphertext ?? "");
				const gives = liar(w, [a, b, c]);
				await gives(lunchOf(w));
				await syncs(a);
				const over = third.toString("base64url");
				const gap = { gap: [1, 3], over };
				expect(await mendedNow(w)).toEqual({ from: 1, at: 4, ...gap });
				await gives(lunchOf(w), second);
				await syncs(a);
				// Its own copy is exact, so it only carries on what it had said.
				expect(await mendedNow(w)).toEqual({ from: 1, at: 5, ...gap });
				await syncs(b);
				// B has a newer one, and not the newest, which it names as A did.
				const next = { from: 2, at: 6, gap: [2, 3], over };
				expect(await mendedNow(w)).toEqual(next);
				await syncs(c);
				await syncs(a);
				return async () => {
					expect(await lunchOn(c, w)).toBe("900000");
					expect(await lunchOn(a, w)).toBe("900000");
					expect(await c.issues()).toEqual([]);
				};
			},
		);
		holds(
			"nor does one on the newest version itself, that the person lets an older copy go over",
			async (w) => {
				const { a, b, c, second } = await three(w);
				await liar(w, [a, b, c])(lunchOf(w), second);
				await syncs(a);
				expect((await kinds(a)).sort()).toEqual(["altered", "withheld"]);
				await a.discard(lunchOf(w));
				await syncs(a);
				expect(await mendedNow(w)).toEqual({ from: 1, at: 4, gap: [1, 3] });
				await syncs(b);
				await syncs(c);
				await syncs(a);
				return async () => {
					expect(await lunchOn(c, w)).toBe("900000");
					expect(await lunchOn(a, w)).toBe("900000");
				};
			},
		);
		holds(
			"nor beside another damaged record, of which this phone has the very copy",
			async (w) => {
				const { a, b, c, second } = await three(w);
				const gives = liar(w, [a, b, c]);
				await gives(recordId(p, w.keys, "Category", w.id.blue), NOBODYS);
				await gives(lunchOf(w), second);
				await syncs(a);
				// The copy of the one proves nothing of the name of the other.
				expect(await kinds(a)).toContain("withheld");
				expect((await wireOf(w, lunchOf(w))).version).toBe(3);
				await syncs(b);
				await syncs(c);
				await syncs(a);
				return () => requireKept(w, c, [a, b]);
			},
		);
		holds(
			"nor under a head that has the nonce of the one this phone remembers",
			async (w) => {
				const head = headId(p, w.keys);
				const [first] = await w.phones(1);
				const remembered = async () =>
					nonceOf((await wireOf(w, head)).ciphertext ?? "");
				const a = first;
				const b = await w.fresh();
				const c = await w.fresh();
				ok(await b.do("expenses.update", edit(w, "Lunch", "500")));
				await b.sync();
				await a.sync();
				const old = await remembered();
				await c.sync();
				ok(await c.do("expenses.update", edit(w, "Lunch", "900000")));
				await syncs(c, 2);
				const gives = liar(w, [a, b, c]);
				await gives(lunchOf(w), NOBODYS);
				await gives(head, old);
				await syncs(a);
				await a.discard(head);
				await syncs(a, 4);
				const now = openWire(p, w.keys, await wireOf(w, head));
				// It is an older copy, whatever the nonce says: nobody vouches for it.
				expect(now).toMatchObject({ payload: { unproven: "" } });
				await syncs(b);
				await syncs(c);
				await syncs(a);
				return () => requireKept(w, c, [a, b]);
			},
		);
		holds(
			"nor one that a head counts only because the person let another record go",
			async (w) => {
				const { a, b, c, second } = await three(w, { isLater: true });
				const red = recordId(p, w.keys, "Category", w.id.red);
				const gives = liar(w, [a, b, c]);
				await gives(red, NOBODYS);
				await gives(lunchOf(w), second);
				await syncs(a);
				await a.discard(red);
				// Lunch is counted under the old name now, which is the one of A's own.
				await syncs(a, 4);
				expect(await mendedNow(w)).toEqual({ from: 2, at: 4, gap: [2, 3] });
				await syncs(b);
				await syncs(c);
				await syncs(a);
				return async () => expect(await lunchOn(c, w)).toBe("900000");
			},
		);
		holds(
			"an account that goes back from an older copy asks for its balance, also when the number says that it is the newest one",
			async (w) => {
				const [a, b] = await w.phones(2);
				const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
				const spent = {
					...{ title: "Taxi", amount: "100", currency: "ARS" },
					...{ date: "2026-12-24", accountId: w.id.cash },
				};
				ok(await b.do("expenses.create", spent));
				await syncs(b, 2);
				const { other, show } = await secondHistory(w);
				const wires = (await w.pulled()).map((r) => {
					if (r.id !== cash) return r;
					const bytes = Buffer.from(r.ciphertext ?? "", "base64url");
					bytes[bytes.length - 1] = 255 - (bytes.at(-1) as number);
					const ciphertext = bytes.toString("base64url");
					return { ...r, version: 1, ciphertext };
				});
				await other.restore(wires);
				show(a);
				await syncs(a);
				return async () => {
					expect(await kinds(a)).toEqual(["check_balance"]);
					expect(await a.store.period.owed()).toEqual([cash]);
				};
			},
		);
		for (const isLater of [false, true])
			holds(
				`a number that is too low makes an older copy neither the newest nor the gap a closed one (${isLater ? "the very number of the copy" : "above it"})`,
				async (w) => {
					const { a, b, c } = await three(w, { isLater });
					const { other, show } = await secondHistory(w);
					const wires = (await w.pulled()).map((r) => {
						if (r.id !== lunchOf(w)) return r;
						const bytes = Buffer.from(r.ciphertext ?? "", "base64url");
						bytes[bytes.length - 1] = 255 - (bytes.at(-1) as number);
						const ciphertext = bytes.toString("base64url");
						return { ...r, version: 2, ciphertext };
					});
					await other.restore(wires);
					for (const phone of [a, b]) show(phone);
					await syncs(a);
					expect(await a.store.period.owed()).toEqual([lunchOf(w)]);
					await syncs(b);
					expect(await b.store.period.owed()).toEqual([lunchOf(w)]);
					show(c);
					await syncs(c);
					return () => requireKept(w, c, [a, b]);
				},
			);
	});

	/**
	 * The second look of the review: the server gives an older vault once more, or an
	 * older name, and somebody puts a copy back in it. No phone can know which head is
	 * the newest, so nothing that writes there can tell. The lists can.
	 */
	describe("an older vault that somebody mended", () => {
		/** Lunch is 12.5 on A, 500 on B and 900,000 on C; the vault of each. */
		async function apart(w: World) {
			const [a, b] = await w.phones(2);
			const c = await w.fresh();
			const vaults = [await w.pulled()];
			for (const [phone, amount] of [
				[b, "500"],
				[c, "900000"],
			] as const) {
				await phone.sync();
				ok(await phone.do("expenses.update", edit(w, "Lunch", amount)));
				await syncs(phone, 2);
				vaults.push(await w.pulled());
			}
			return { a, b, c, vaults };
		}
		const isAsked = (c: Phone) => async () =>
			expect(await lossesOn(c)).toEqual(["edited Expense amount"]);
		for (const isEdited of [false, true])
			holds(
				`the whole of it with the record damaged, and two copies go back in turn${isEdited ? ", and an edit on top" : ""}`,
				async (w) => {
					const { a, b, c, vaults } = await apart(w);
					const { other, show } = await secondHistory(w);
					await other.restore(vaults[1] as WireRecordDto[]);
					await other.damage(lunchOf(w));
					for (const phone of [a, b]) {
						show(phone);
						await syncs(phone);
					}
					if (isEdited) {
						ok(await b.do("expenses.update", edit(w, "Lunch", "700")));
						await syncs(b);
					}
					show(c);
					await syncs(c);
					expect(await lunchOn(c, w)).toBe(isEdited ? "700" : "500");
					return isAsked(c);
				},
			);
		holds(
			"a damaged head, and the oldest name on the newest version: one tap on the head",
			async (w) => {
				const { a, c, vaults } = await apart(w);
				const head = headId(p, w.keys);
				const { other, show } = await secondHistory(w);
				const bytesOf = (vault: WireRecordDto[] | undefined, id: string) =>
					Buffer.from(
						vault?.find((r) => r.id === id)?.ciphertext ?? "",
						"base64url",
					);
				const newest = await w.pulled();
				const wires = newest.map((r) => {
					if (r.id !== lunchOf(w) && r.id !== head) return r;
					const bytes = bytesOf(newest, r.id);
					if (r.id !== head) bytesOf(vaults[0], r.id).copy(bytes, 18, 18, 42);
					bytes[bytes.length - 1] = 255 - (bytes.at(-1) as number);
					return { ...r, ciphertext: bytes.toString("base64url") };
				});
				await other.restore(wires);
				show(a);
				await syncs(a);
				await a.discard(head);
				await syncs(a, 4);
				show(c);
				await syncs(c, 4);
				return async () => {
					if ((await lunchOn(c, w)) !== "900000") await isAsked(c)();
				};
			},
		);
	});

	holds(
		"two honest damages one after the other leave no gap that nobody can close",
		async (w) => {
			const [a, b] = await w.phones(2);
			const c = await w.fresh();
			ok(await b.do("expenses.update", edit(w, "Lunch", "500")));
			await b.sync();
			await c.sync();
			ok(await c.do("expenses.update", edit(w, "Lunch", "900000")));
			await syncs(c, 2);
			for (const phone of [a, b]) {
				await w.backend.damage(lunchOf(w));
				await syncs(phone);
			}
			for (let n = 0; n < 3; n++)
				for (const phone of [c, a, b]) await phone.sync();
			return async () => {
				for (const phone of [a, b, c]) {
					expect(await lunchOn(phone, w)).toBe("900000");
					expect(await phone.issues()).toEqual([]);
					expect(await phone.store.period.owed()).toEqual([]);
				}
				const before = await w.pulled();
				for (const phone of [a, b, c]) await phone.sync();
				expect(await w.pulled()).toEqual(before);
			};
		},
	);

	describe("two histories", () => {
		for (const how of ["another field", "the same field", "deleted"] as const)
			holds(`C1: one shown to a phone of the other (${how})`, async (w) => {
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
			});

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
		holds(
			"Y2: a phone put back to its own backup vouches for nothing it forgot",
			async (w) => {
				const [a, c] = await w.phones(2);
				a.outside.isKept = true;
				await a.restart();
				ok(await a.do("expenses.update", edit(w, "Lunch", "4")));
				await a.sync();
				await c.sync();
				const backup = await a.actions.entries("");
				const { show } = await secondHistory(w);
				ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
				await a.sync();
				await c.sync();
				await a.putBack(backup);
				show(a);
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
		holds(
			"Y1: two turn-ons end at one head version, and a commit tells them apart",
			async (w) => {
				const first = await w.upload(w.rows, newPeriod(p));
				await w.restore([]);
				const second = await w.upload(w.rows, newPeriod(p));
				expect(second.head).toMatchObject({
					id: first.head.id,
					version: first.head.version,
				});
				return () => expect(second.head).not.toEqual(first.head);
			},
		);
	});

	describe("an honest server that was restored", () => {
		for (const how of ["the same field", "deleted"] as const)
			holds(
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
		holds(
			"a head that went back from a phone's copy names an upload whose rows are gone: they are listed (seed 26000279)",
			async (w) => {
				const [a, c] = await w.phones(2);
				const backup = await w.pulled();
				const taxi = {
					...{ title: "Taxi", amount: "4", currency: "ARS" },
					...{ date: "2026-12-24", accountId: w.id.cash },
				};
				const { expense } = ok<{ expense: { id: string } }>(
					await a.do("expenses.create", taxi),
				);
				await syncs(a);
				const more = { ...taxi, id: expense.id, amount: "900000" };
				ok(await a.do("expenses.update", more));
				// Stored, and A does not hear of it.
				a.faults.writes = async (batch) => {
					a.faults.writes = undefined;
					await w.vault.writes(batch);
					throw Object.assign(new Error("down"), { status: 503 });
				};
				await a.sync();
				await syncs(c);
				await w.restore(backup);
				const head = headId(p, w.keys);
				await w.backend.damage(head);
				await syncs(c);
				await c.discard(head);
				await syncs(c);
				await syncs(a);
				return async () =>
					expect((await lossesOn(a)).map((x) => x.trim()).sort()).toEqual([
						"added AccountLeg",
						"added Expense",
					]);
			},
		);
		// Seldom met by the random rounds: an entry that is listed without its leg would
		// come back, or go, and move no money.
		for (const [how, change] of [
			["new and taken by the restore", "added"],
			["deleted, and there again", "removed"],
			["edited, and deleted by somebody who had not seen that", "added"],
		] as const)
			it(`an entry that is ${how} is listed with its leg, and a Keep moves its money`, async () => {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				const paid = (amount: string) => ({
					...{ title: "Taxi", amount, currency: "ARS" },
					...{ date: "2026-12-24", accountId: w.id.cash },
				});
				const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
				const cashOn = async (phone: Phone) =>
					Number((await phone.rows())[cash]?.row.balance);
				const start = await cashOn(a);
				const isNew = how.startsWith("new");
				const empty = await w.pulled();
				const { expense } = ok<{ expense: { id: string } }>(
					await a.do("expenses.create", paid("900")),
				);
				const { id } = expense;
				await syncs(a);
				await syncs(b);
				const backup = isNew ? empty : await w.pulled();
				if (change === "removed")
					ok(await a.do("expenses.delete", { params: { id } }));
				else if (!isNew)
					ok(await a.do("expenses.update", { id, ...paid("950") }));
				await syncs(a);
				await w.restore(backup);
				if (how.startsWith("edited")) {
					await syncs(b);
					ok(await b.do("expenses.delete", { params: { id } }));
					await syncs(b);
				}
				await syncs(a);
				const choice = await choiceOn(a);
				expect((await lossesOn(a)).map((x) => x.trim()).sort()).toEqual([
					`${change} AccountLeg`,
					`${change} Expense`,
				]);
				ok(await a.retry(choice.id));
				await syncs(a);
				const left = change === "removed" ? start : start - 900;
				expect([await cashOn(a), await cashOn(await w.fresh())]).toEqual([
					left,
					left,
				]);
			});
		// A time never goes back, so after one edit from a phone whose clock is ahead
		// every later edit of that field has the same one.
		for (const isEdited of [false, true])
			holds(
				`the clock of a phone was a month ahead once: a lost edit is listed all the same${isEdited ? ", also when that phone edits the field again" : ""}`,
				async (w) => {
					const [a, b] = await w.phones(2);
					const ahead = { at: "2027-01-20T00:00:00.000Z" };
					ok(await b.do("expenses.update", edit(w, "Lunch", "500"), ahead));
					await syncs(b);
					await syncs(a);
					const backup = await w.pulled();
					ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
					await syncs(a);
					await w.restore(backup);
					if (isEdited) {
						await syncs(b);
						ok(await b.do("expenses.update", edit(w, "Lunch", "7")));
						await syncs(b);
					}
					await syncs(a);
					expect(await lunchOn(a, w)).toBe(isEdited ? "7" : "500");
					return async () =>
						expect(await lossesOn(a)).toEqual(["edited Expense amount"]);
				},
			);
		for (const isAhead of [false, true])
			holds(
				`a later edit of the same field by somebody who had seen mine asks nothing${isAhead ? ", whatever the clocks say" : ""}`,
				async (w) => {
					const [a, b] = await w.phones(2);
					const at = isAhead ? { at: "2027-01-20T00:00:00.000Z" } : {};
					ok(await a.do("expenses.update", edit(w, "Lunch", "900000"), at));
					await syncs(a);
					await syncs(b);
					ok(await b.do("expenses.update", edit(w, "Lunch", "7")));
					await syncs(b);
					// Also when the server goes back to it.
					const backup = await w.pulled();
					ok(await b.do("expenses.update", edit(w, "Lunch", "8")));
					await syncs(b);
					await w.restore(backup);
					await syncs(a);
					expect(await lunchOn(a, w)).toBe("7");
					return async () => expect(await lossesOn(a)).toEqual([]);
				},
			);
		holds(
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
		holds(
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
		holds(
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

	/** A is given this version of Lunch in the place of the one the vault has. */
	const gives = (w: World, phone: Phone, ciphertext: string) => {
		phone.faults.changes = async () => {
			const { records, ...page } = await w.vault.changes({});
			return {
				...page,
				records: records.map((r) =>
					r.id === lunchOf(w) ? { ...r, ciphertext } : r,
				),
			};
		};
	};
	const lunchIn = async (w: World) =>
		(await w.pulled()).find((r) => r.id === lunchOf(w))?.ciphertext as string;

	holds(
		"a choice stays when the server gives the lost version once more, in a vault that nothing proves",
		async (w) => {
			w.backend.pageSize = 500;
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
			await syncs(a);
			const mine = await lunchIn(w);
			await w.restore(backup);
			await syncs(b);
			ok(await b.do("expenses.update", edit(w, "Lunch", "1")));
			await syncs(b);
			await syncs(a);
			expect(await lossesOn(a)).toEqual(["edited Expense amount"]);
			gives(w, a, mine);
			await syncs(a);
			expect(await kinds(a)).toContain("withheld");
			expect(await lunchOn(a, w)).toBe("1");
			return async () =>
				expect(await lossesOn(a)).toContain("edited Expense amount");
		},
	);
	holds(
		"what a tap took in a vault that nothing proves goes by no receipt of another phone",
		async (w) => {
			w.backend.pageSize = 500;
			const [a, b] = await w.phones(2);
			const c = await w.fresh();
			const { other, show } = await secondHistory(w);
			other.pageSize = 500;
			show(b);
			ok(await b.do("expenses.update", edit(w, "Lunch", "900000")));
			await syncs(b);
			const theirs = (await other.vault.changes({})).records;
			ok(await a.do("expenses.update", edit(w, "Lunch", "4")));
			await syncs(a);
			await syncs(c);
			const lunch = theirs.find((r) => r.id === lunchOf(w));
			gives(w, a, lunch?.ciphertext as string);
			await syncs(a);
			await a.discard(lunchOf(w));
			expect(await lunchOn(a, w)).toBe("900000");
			const receipt = await c.store.period.receiptFor();
			expect(receipt).not.toBeNull();
			return async () =>
				expect(await a.store.period.read(receipt ? [receipt] : [])).not.toBe(
					"whole",
				);
		},
	);

	/**
	 * A vault that nothing proves is a moment's word of the server. What a phone makes
	 * of it for good, passes on, or drops because of it, would outlive that word
	 * (proven.ts). Each day ends with the truth, or with a receipt that is not of it.
	 */
	describe("a vault in doubt", () => {
		type Change = (record: WireRecordDto) => WireRecordDto | null;
		/** The phone is given all of this vault at each look, with some of it changed, and writes there. `more`: records it has not. */
		const given = (
			phone: Phone,
			vault: Vault,
			change: Change = (r) => r,
			more: readonly WireRecordDto[] = [],
		) => {
			let n = 0;
			phone.faults.writes = vault.writes;
			phone.faults.changes = async () => {
				const { records, ...page } = await vault.changes({});
				const isThere = new Set(records.map(({ id }) => id));
				const all = [
					...records.flatMap((r) => change(r) ?? []),
					...more.filter(({ id }) => !isThere.has(id)),
				];
				return { ...page, cursor: `f${++n}`, records: all };
			};
		};
		const isOf =
			(id: string, wire: WireRecordDto | undefined): Change =>
			(r) =>
				r.id === id ? (wire ?? null) : r;
		/** Garbage under a nonce that nobody drew. */
		const garbled =
			(id: string): Change =>
			(r) => {
				if (r.id !== id) return r;
				const bytes = Buffer.from(r.ciphertext as string, "base64url");
				Buffer.alloc(24, 7).copy(bytes, 18);
				return { ...r, ciphertext: bytes.toString("base64url") };
			};
		const red = (w: World) => recordId(p, w.keys, "Category", w.id.red);
		const twoOf = async (w: World) => {
			w.backend.pageSize = 500;
			const { other } = await secondHistory(w);
			other.pageSize = 500;
			return other;
		};
		const wireIn = async (vault: Vault, id: string) =>
			(await vault.changes({})).records.find((r) => r.id === id);
		const amount = async (phone: Phone, w: World, value: string) => {
			ok(await phone.do("expenses.update", edit(w, "Lunch", value)));
			await syncs(phone);
		};
		const rename = async (phone: Phone, w: World, name: string) => {
			ok(await phone.do("categories.update", { id: w.id.red, name }));
			await syncs(phone);
		};
		/** Whether A would drop its rows on the receipt of B, which has another lunch. */
		const readsWhole = async (a: Phone, b: Phone) => {
			const receipt = await b.store.period.receiptFor();
			expect(receipt).not.toBeNull();
			const said = receipt ? [receipt] : [];
			return [
				await a.store.period.read(said),
				await a.store.period.mayGo(said),
			];
		};

		holds(
			"a phone tells nobody there of an upload it knows from another one (seed 91000636)",
			async (w) => {
				const [a, b] = await w.phones(2);
				const c = await w.fresh();
				const other = await twoOf(w);
				given(b, other.vault);
				await amount(a, w, "900000");
				await syncs(c);
				await amount(b, w, "1");
				await rename(b, w, "Rojo");
				given(c, other.vault, garbled(lunchOf(w)));
				await syncs(c);
				await syncs(b);
				return async () =>
					expect(await readsWhole(a, b)).toEqual(["lacking", false]);
			},
		);
		holds("the uploads that a head counts are not known by it", async (w) => {
			const [a, b] = await w.phones(2);
			const other = await twoOf(w);
			await amount(a, w, "900000");
			const head = headId(p, w.keys);
			const theirs = (await w.pulled()).find(({ id }) => id === head);
			given(b, other.vault, isOf(head, theirs));
			b.faults.writes = async () => {
				throw Object.assign(new Error("down"), { status: 503 });
			};
			await syncs(b);
			expect(await kinds(b)).toContain("withheld");
			given(b, other.vault);
			await syncs(b);
			expect(await kinds(b)).toEqual([]);
			for (const name of ["R1", "R2", "R3"]) await rename(b, w, name);
			expect(await lunchOn(b, w)).toBe("12.5");
			return async () =>
				expect(await readsWhole(a, b)).toEqual(["lacking", false]);
		});
		/** A vault whose head counts A's 900,000, and has a lunch that was never stored: C put its own copy of Red back there, and made the sums anew. */
		const madeAnew = async (w: World, a: Phone): Promise<Vault> => {
			const c = await w.fresh();
			const refused = await refusedRent(w, a);
			const third = await memoryBackend();
			third.pageSize = 500;
			await third.restore(
				(await w.pulled()).map((r) =>
					r.id === lunchOf(w)
						? { ...r, ciphertext: refused }
						: (garbled(red(w))(r) as WireRecordDto),
				),
			);
			given(c, third.vault);
			await syncs(c);
			await c.discard(red(w));
			await syncs(c);
			return third.vault;
		};
		holds(
			"nor by a head whose sums somebody made anew, though its vault adds up",
			async (w) => {
				const [a, b] = await w.phones(2);
				const other = await twoOf(w);
				given(b, await madeAnew(w, a));
				await syncs(b);
				expect(await b.store.issues()).toMatchObject([{ kind: "unproven" }]);
				expect(await lunchOn(b, w)).toBe("100");
				given(b, other.vault);
				await syncs(b);
				for (let n = 0; n < 2; n++) {
					for (const { id } of await b.issues()) await b.discard(id);
					await syncs(b);
				}
				for (const name of ["R1", "R2", "R3"]) await rename(b, w, name);
				expect(await lunchOn(b, w)).toBe("12.5");
				return async () =>
					expect(await readsWhole(a, b)).toEqual(["lacking", false]);
			},
		);
		it("nor do the rows of such a vault go by a receipt that is not of them, wherever the app died", async () => {
			let taken = 0;
			for (let crashIn = 0; ; crashIn++) {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				const receipt = await b.store.period.receiptFor();
				w.backend.pageSize = 500;
				given(b, await madeAnew(w, a));
				b.faults.crashIn = crashIn;
				await b.sync().catch(() => undefined);
				const isOver = b.faults.crashIn !== undefined;
				b.faults.crashIn = undefined;
				await b.restart();
				if ((await lunchOn(b, w)) === "100") {
					taken++;
					const said = await b.store.period.read(receipt ? [receipt] : []);
					expect([crashIn, said]).not.toEqual([crashIn, "whole"]);
				}
				if (isOver) break;
			}
			expect(taken).toBeGreaterThan(1);
		});
		holds(
			"a choice stays when the lost version is given once more and the cache is cleared after it",
			async (w) => {
				w.backend.pageSize = 500;
				const [a, b] = await w.phones(2);
				const backup = await w.pulled();
				await amount(a, w, "900000");
				const mine = await wireIn(w.vault, lunchOf(w));
				await w.restore(backup);
				await syncs(b);
				await amount(b, w, "1");
				await syncs(a);
				expect(await lossesOn(a)).toEqual(["edited Expense amount"]);
				given(a, w.vault, isOf(lunchOf(w), mine));
				await a.wipeCache();
				await syncs(a);
				expect(await lunchOn(a, w)).toBe("900000");
				a.faults.changes = a.faults.writes = undefined;
				await a.wipeCache();
				await syncs(a);
				expect(await lunchOn(a, w)).toBe("1");
				return async () =>
					expect(await lossesOn(a)).toEqual(["edited Expense amount"]);
			},
		);
		for (const what of [
			"a change",
			"a new row",
			"a change of a row it doesn't give at all",
		] as const)
			holds(
				`${what} of an upload the server names and holds back is this phone's own, and is listed when another vault lacks it`,
				async (w) => {
					const [a, b] = await w.phones(2);
					const other = await twoOf(w);
					given(b, other.vault);
					const isTaxi = what !== "a change";
					const old = await wireIn(w.vault, lunchOf(w));
					const wanted = what.startsWith("a change") ? 2 : 1;
					let id = lunchOf(w);
					// The version A wrote is never given.
					given(a, w.vault, (r) =>
						r.id === id && r.version >= wanted
							? isTaxi
								? null
								: (old as WireRecordDto)
							: r,
					);
					if (isTaxi) {
						const taxi = {
							...{ title: "Taxi", amount: "4", currency: "ARS" },
							...{ date: "2026-12-24", accountId: w.id.cash },
						};
						const made = await a.do("expenses.create", taxi);
						const { expense } = ok<{ expense: { id: string } }>(made);
						id = recordId(p, w.keys, "Expense", expense.id);
						await syncs(a);
						if (wanted === 2) {
							const more = { ...taxi, id: expense.id, amount: "900000" };
							ok(await a.do("expenses.update", more));
							await syncs(a);
						}
					} else await amount(a, w, "900000");
					expect(await kinds(a)).toContain("withheld");
					await rename(b, w, "Rojo");
					await rename(b, w, "Red");
					given(a, other.vault);
					await syncs(a);
					for (const issue of await a.issues())
						if (issue.kind === "older" || issue.kind === "missing")
							await a.discard(issue.id);
					await syncs(a);
					return async () =>
						expect((await lossesOn(a)).map((x) => x.trim()).sort()).toEqual(
							isTaxi
								? ["added AccountLeg", "added Expense"]
								: ["edited Expense amount"],
						);
				},
			);
		holds(
			"a change that is there already waits, and is sent when the truth lacks it",
			async (w) => {
				const [a, c] = await w.phones(2);
				const other = await twoOf(w);
				const name = "Rojo";
				ok(await a.do("categories.update", { id: w.id.red, name }));
				a.faults.writes = async (batch) => {
					a.faults.writes = undefined;
					await other.vault.writes(batch);
					throw Object.assign(new Error("down"), { status: 503 });
				};
				await a.sync();
				const mine = await wireIn(other.vault, red(w));
				// The head goes past what A sent on, so that stays in its journal too.
				await amount(c, w, "7");
				given(a, w.vault, isOf(red(w), mine));
				await syncs(a);
				expect(await kinds(a)).toContain("withheld");
				expect(await countUnsent(a.actions)).toBe(0);
				a.faults.changes = undefined;
				a.faults.writes = async () => {
					throw Object.assign(new Error("down"), { status: 503 });
				};
				await a.wipeCache();
				await syncs(a);
				// The truth lacks it, so there is something to send again.
				expect(await countUnsent(a.actions)).toBe(1);
				a.faults.writes = undefined;
				await syncs(a);
				const nameOn = async (phone: Phone) =>
					(await phone.rows())[red(w)]?.row.name;
				return async () =>
					expect([await nameOn(a), await nameOn(await w.fresh())]).toEqual([
						name,
						name,
					]);
			},
		);
		it("nor does such a change hold up new rates, or count as unsent, on an honest server with a record that nobody here has a copy of", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const c = await w.fresh();
			await rename(b, w, "Rojo");
			await w.backend.damage(red(w), { nonce: true, raised: true });
			await syncs(a);
			expect(await kinds(a)).toContain("withheld");
			const same = { id: w.id.blue, name: "Mar" };
			ok(await c.do("categories.update", same));
			await syncs(c);
			ok(await a.do("categories.update", same));
			// Until it ran on what is there, it is a change like any other.
			expect(await countUnsent(a.actions)).toBe(1);
			for (const value of ["1500", "1600"]) {
				w.rate(value);
				const said = await a.sync();
				expect(said.status).toBe("ok");
				expect(said.ratesWait).toBeUndefined();
				expect(await countUnsent(a.actions)).toBe(0);
			}
			// It runs still, and would be sent on if protection ended elsewhere.
			expect(await countWaiting(a.actions)).toBe(1);
			ok(await a.do("expenses.update", edit(w, "Lunch", "77")));
			a.faults.writes = async () => {
				throw Object.assign(new Error("down"), { status: 503 });
			};
			await a.sync();
			w.rate("1700");
			expect((await a.sync()).ratesWait).toBe(true);
			expect(await countUnsent(a.actions)).toBe(1);
			a.faults.writes = undefined;
			await syncs(a);
			expect((await a.sync()).ratesWait).toBeUndefined();
			expect(await countUnsent(a.actions)).toBe(0);
			// Nor is it listed as waiting when protection was turned off and on again.
			await w.restore([]);
			await w.upload(w.rows, newPeriod(p));
			expect((await a.sync()).otherPeriod).toBe(true);
			expect(await countWaiting(a.actions)).toBe(1);
			expect(await kinds(a)).not.toContain("held");
		});
		const waitingOn = async (phone: Phone) =>
			(await phone.actions.entries("action:")).flatMap(([, text]) => {
				const { action, sentAt } = JSON.parse(text);
				return action && !sentAt ? [action.route.join(".")] : [];
			});
		holds(
			"what was typed and taken back there is over, and so is what is true of rows that were proven before",
			async (w) => {
				w.backend.pageSize = 500;
				const [a] = await w.phones(1);
				const c = await w.fresh();
				const name = (await a.rows())[red(w)]?.row.name;
				const refused = await refusedRent(w, a);
				ok(await a.do("categories.update", { id: w.id.red, name }));
				given(a, w.vault, (r) =>
					r.id === lunchOf(w) ? { ...r, ciphertext: refused } : r,
				);
				await syncs(a);
				expect(await kinds(a)).toContain("withheld");
				const before = await waitingOn(a);
				// From here on it has a row that no head accounts for.
				await rename(c, w, "Rojo");
				await syncs(a);
				const { undo } = ok<{ undo: string }>(
					await a.do("expenses.create", {
						...{ title: "Taxi", amount: "5", currency: "ARS" },
						...{ date: "2026-12-24", accountId: w.id.cash },
					}),
				);
				ok(await a.do("expenses.undo", { token: undo }));
				await syncs(a);
				return async () => {
					expect([before, await waitingOn(a)]).toEqual([[], []]);
					expect(await kinds(a)).not.toContain("refused");
				};
			},
		);
		holds(
			"a write that was refused stays listed when a row of it comes from another vault",
			async (w) => {
				w.backend.pageSize = 500;
				const [a, b] = await w.phones(2);
				const backup = await w.pulled();
				const { id } = ok<{ id: string }>(
					await a.do("transfers.create", {
						...{ from: w.id.cash, to: w.id.bank, amount: "100" },
					}),
				);
				a.faults.writes = async (batch) => {
					a.faults.writes = undefined;
					await w.vault.writes(batch);
					throw new Error("the connection dropped");
				};
				await a.sync();
				await b.sync();
				const had = await w.pulled();
				await w.restore(backup);
				const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
				await w.backend.damage(cash, { key: true });
				await syncs(a);
				expect(await kinds(a)).toContain("refused");
				given(a, w.vault, (r) => r, had);
				await syncs(a);
				expect(await kinds(a)).toContain("withheld");
				a.faults.changes = a.faults.writes = undefined;
				await a.wipeCache();
				await syncs(a);
				const all = await (await w.fresh()).rows();
				expect(all[recordId(p, w.keys, "Transfer", id)]).toBeUndefined();
				return async () => expect(await kinds(a)).toContain("refused");
			},
		);
		holds(
			"an upload that another head is past stays in the journal, and a receipt that knows it settles it",
			async (w) => {
				const [a, b] = await w.phones(2);
				const other = await twoOf(w);
				given(b, other.vault);
				for (const name of ["R1", "R2"]) await rename(b, w, name);
				// Stored, and the answer is lost.
				ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
				a.faults.writes = async (batch) => {
					await w.vault.writes(batch);
					throw Object.assign(new Error("down"), { status: 503 });
				};
				await a.sync();
				const c = await w.fresh();
				expect(await lunchOn(c, w)).toBe("900000");
				given(a, other.vault, isOf(red(w), undefined));
				a.faults.writes = async () => {
					throw Object.assign(new Error("down"), { status: 503 });
				};
				await syncs(a);
				expect(await kinds(a)).toContain("withheld");
				const receipt = await c.store.period.receiptFor();
				await a.store.period.settleKnown(receipt ? [receipt] : []);
				return async () => expect(await waitingOn(a)).toEqual([]);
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
				holds(name, day);
			}
	});

	// As a phone never writes them: what is true of one it did is no reason to
	// believe the rest.
	for (const isMade of [true, false])
		holds(
			`a gap that names a sealing this phone had closes ${isMade ? "for a content made of it, and what this phone's own copy missed stays" : "for no other content"}`,
			async (w) => {
				const [a, b] = await w.phones(2);
				const c = await w.fresh();
				ok(await b.do("expenses.update", edit(w, "Lunch", "500")));
				await b.sync();
				await c.sync();
				ok(await c.do("expenses.update", edit(w, "Lunch", "900000")));
				await syncs(c, 2);
				const now = async () => {
					const all = await w.pulled();
					const wire = all.find((r) => r.id === lunchOf(w)) as WireRecordDto;
					const opened = openWire(p, w.keys, wire);
					if (!("payload" in opened)) throw new Error("Nobody can read it");
					return { ...opened, wire };
				};
				const third = await now();
				const mine = pairOf(p, 3, third.payload);
				for (const phone of [a, b, c]) {
					if (phone !== c) await w.backend.damage(lunchOf(w));
					await syncs(phone);
				}
				const { payload, wire } = await now();
				const { gap, over } = payload.mended as Payload;
				expect(gap).toEqual([3, 4]);
				const words = await w.words();
				const seen = [isMade ? mine : "3:AAAAAAAA"];
				const mended = {
					from: 3,
					at: 6,
					gap: [1, 3],
					over: sealOf(third.wire),
				};
				await w.put({
					[lunchOf(w)]: w.sealAny(
						lunchOf(w),
						wire.version,
						withWords({ ...payload, mended }, { ...words, seen }),
					),
				});
				await syncs(c);
				const after = (await now()).payload.mended;
				return () =>
					expect(after).toEqual(isMade ? { ...mended, gap, over } : mended);
			},
		);

	// Only 32 versions fit in a record. Whoever slept through more of them has to be
	// asked about what is lost, and about nothing else.
	describe("more versions than a record can name", () => {
		const writes = async (w: World, phone: Phone, amounts: string[]) => {
			for (const amount of amounts) {
				ok(await phone.do("expenses.update", edit(w, "Lunch", amount)));
				await phone.sync();
			}
		};
		const upTo = (n: number) =>
			Array.from({ length: n }, (_, i) => String(i + 1));
		for (const lost of [3, 40])
			holds(
				`a restore takes ${lost} of them, and another phone writes three over the last one`,
				async (w) => {
					const [a, b] = await w.phones(2);
					const backup = await w.pulled();
					await writes(w, a, upTo(lost - 1));
					await writes(w, a, ["900000"]);
					await w.restore(backup);
					await b.sync();
					await writes(w, b, ["7", "8", "9"]);
					await syncs(a);
					return async () =>
						expect(await lossesOn(a)).toEqual(["edited Expense amount"]);
				},
			);
		for (const word of ["keep", "discard"] as const)
			holds(
				`F1: a loss is decided on (${word}) in a row of 40 versions, and a phone that slept since the first asks about nothing`,
				async (w) => {
					const [a, b] = await w.phones(2);
					const c = await w.fresh();
					await writes(w, b, upTo(38));
					await syncs(a);
					const backup = await w.pulled();
					await writes(w, a, ["900000"]);
					await w.restore(backup);
					await syncs(b);
					ok(await b.do("expenses.update", edit(w, "Lunch 2", "38")));
					await syncs(b);
					await syncs(a);
					const { id } = await choiceOn(a);
					if (word === "keep") ok(await a.retry(id));
					else await a.discard(id);
					await syncs(a);
					expect(await lunchOn(a, w)).toBe(word === "keep" ? "900000" : "38");
					await syncs(c);
					await syncs(b);
					return async () =>
						expect([await lossesOn(c), await lossesOn(b)]).toEqual([[], []]);
				},
			);
		/** What a record says that its writer had seen. */
		const seenIn = async (w: World) => {
			const wire = (await w.pulled()).find((r) => r.id === lunchOf(w));
			const opened = openWire(p, w.keys, wire as WireRecordDto);
			return "seen" in opened ? opened.seen : [];
		};
		holds(
			"a repair and a Keep in it: a list that was cut just above a version doesn't say that it was never seen",
			async (w) => {
				const [a, b] = await w.phones(2);
				const c = await w.fresh();
				const slept = await w.fresh();
				await writes(w, c, ["500"]);
				await syncs(slept);
				await syncs(a);
				await w.backend.damage(lunchOf(w));
				// B puts version 1 back as version 3, and writes on top of that.
				await syncs(b);
				await writes(w, b, ["7"]);
				await syncs(c);
				expect(await lossesOn(c)).toEqual(["edited Expense amount"]);
				ok(await c.retry((await choiceOn(c)).id));
				await syncs(c);
				await syncs(a);
				expect(await lossesOn(a)).toEqual([]);
				for (let n = 0; !(await seenIn(w)).at(-1)?.startsWith("3:"); n++)
					await writes(w, c, [String(n + 10)]);
				await syncs(slept);
				return async () => expect(await slept.issues()).toEqual([]);
			},
		);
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
