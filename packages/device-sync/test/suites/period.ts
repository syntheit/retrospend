/** Protection turned off and on again elsewhere: whose vault this is, and what a receipt allows. */
import {
	type KnownUploads,
	type ReceiptPurpose,
	receiptTag,
	sealKnownUploads,
} from "@retrospend/crypto";
import { expect, it } from "vitest";
import { uploadAll } from "../../src";
import { type Batch, countUnsent } from "../../src/action-log";
import { newPeriod } from "../../src/period";
import { headId, recordId } from "../../src/records";
import type { Receipt } from "../../src/types";
import { balanceOf, spend, titles } from "../ledger";
import { type NewWorld, ok, type Phone, p, type World } from "../world";

const kinds = async (phone: Phone) =>
	(await phone.issues()).map((i) => i.kind).sort();
const buy = async (w: World, phone: Phone, title: string, amount: string) =>
	ok(await phone.do("expenses.create", spend(w, title, amount)));
const secretOf = (known: { secret: string } | null) =>
	Uint8Array.from(Buffer.from(known?.secret as string, "base64url"));
/** A receipt as a phone would leave it, with any content. */
const withKnows = (
	secret: Uint8Array,
	userId: string,
	head: number,
	knows: string,
	purpose?: ReceiptPurpose,
): Receipt => ({
	head,
	knows,
	tag: receiptTag(p, secret, userId, { head, knows }, purpose),
});
const made = (
	secret: Uint8Array,
	userId: string,
	head: number,
	known: KnownUploads,
	purpose?: ReceiptPurpose,
) =>
	withKnows(
		secret,
		userId,
		head,
		sealKnownUploads(p, secret, userId, known),
		purpose,
	);
const decideAll = async (phone: Phone) => {
	for (const { id } of await phone.issues()) await phone.discard(id);
};
/** One phone turns protection off and leaves its receipt; then it is turned on again. `keys`: with another key set. */
async function offAndOn(w: World, by: Phone, keys: "same" | "new") {
	const receipt = (await by.store.period.receiptFor()) as Receipt;
	if (keys === "new") await w.newKeySet();
	else {
		await w.restore([]);
		await w.upload();
	}
	return receipt;
}

export function periodSuite(newWorld: NewWorld) {
	it("a phone that slept through an off and on goes on in the new vault with a receipt that fits, and its unsent writes too", async () => {
		for (const keys of ["same", "new"] as const) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await buy(w, a, "Old", "1");
			await a.sync();
			await b.sync();
			await buy(w, b, "Taxi", "100");
			ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
			const receipt = await offAndOn(w, a, keys);
			await a.restart();
			// Deleted in the plain account in between, so the phone's delete is refused.
			const gone = recordId(p, w.keys, "Expense", w.id.lunch);
			await w.put({
				[gone]: { table: "Expense", id: w.id.lunch, deleted: true },
			});
			expect(await b.sync(), keys).toMatchObject({
				status: "syncing",
				otherPeriod: true,
				sent: 0,
			});
			expect(await b.store.period.fits([receipt])).toBe(true);
			expect(await b.store.period.startOver([receipt])).toBe(true);
			expect(await b.sync()).toMatchObject({ status: "ok", sent: 1 });
			expect(await b.issues()).toMatchObject([
				{ kind: "refused", action: { route: ["expenses", "delete"] } },
			]);
			// What was confirmed in the old vault is not carried over.
			expect(await titles(b)).toEqual(["Taxi"]);
			expect(await b.rows()).toEqual(await (await w.fresh()).rows());
			expect(await balanceOf(b, w.id.cash)).toBe("900");
			expect((await b.store.period.known())?.secret).not.toBe(undefined);
			// That receipt is of the period before.
			expect(await b.store.period.fits([receipt])).toBe(false);
		}
	});

	it("without a receipt that fits nothing is dropped or sent, and the unsent writes are held and listed", async () => {
		for (const keys of ["same", "new"] as const) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await buy(w, a, "Old", "1");
			await a.sync();
			// The other phone knows a newer head than the one the receipt names.
			const early = (await a.store.period.receiptFor()) as Receipt;
			await b.sync();
			await buy(w, b, "Tea", "10");
			await b.sync();
			await buy(w, b, "Taxi", "100");
			const before = await b.rows();
			const own = await b.store.period.known();
			await offAndOn(w, a, keys);
			b.faults.writes = async () => expect.unreachable();
			const bad: Receipt[] = [
				early,
				{ ...early, head: 99 },
				{ ...early, tag: "" },
				made(new Uint8Array(32), w.userId, 99, {}),
				made(secretOf(own), "user_2", 99, {}),
				// The tag is right, and what it covers cannot be read.
				withKnows(secretOf(own), w.userId, 99, "x".repeat(1419)),
			];
			for (let n = 0; n < 2; n++) {
				expect(await b.sync()).toMatchObject({
					status: "syncing",
					otherPeriod: true,
				});
				expect(await b.store.period.fits(bad)).toBe(false);
				// The first is true, and knows less than this phone.
				expect(await b.store.period.read(bad)).toBe("lacking");
				expect(await b.store.period.read(bad.slice(1))).toBeNull();
				expect(await b.store.period.startOver(bad)).toBe(false);
				expect(await b.issues()).toMatchObject([
					{ kind: "held", action: { input: { title: "Taxi" } } },
				]);
				expect(await b.rows()).toEqual(before);
				expect(await b.store.period.known()).toEqual(own);
				await b.restart();
			}
			const [held] = await b.issues();
			expect(await b.retry(held?.id as string)).toMatchObject({
				error: { code: "other_period" },
			});
			expect(await kinds(b)).toEqual(["held"]);
			await b.discard(held?.id as string);
			expect(await b.issues()).toEqual([]);
			expect(await b.kept()).toHaveLength(1);
		}
	});

	it("an old head of an earlier period served again is not taken for a newer one, and the phone goes on when its own vault is back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		for (const title of ["One", "Two", "Three"]) {
			await buy(w, a, title, "1");
			await a.sync();
		}
		await b.sync();
		const old = await w.pulled();
		const receipt = await offAndOn(w, a, "same");
		expect(await b.store.period.startOver([receipt])).toBe(true);
		const now = await w.pulled();
		// Right after it left that period, and once it is in the new one.
		for (const isIn of [false, true]) {
			await w.restore(old);
			await buy(w, b, `Taxi ${isIn}`, "100").catch(() => undefined);
			expect(await b.sync()).toMatchObject({ otherPeriod: true, sent: 0 });
			await w.restore(now);
			expect(await b.sync()).toMatchObject({ status: "ok" });
			expect(await kinds(b)).toEqual([]);
			expect(await titles(b)).toEqual(
				isIn ? ["Lunch", "Taxi true"] : ["Lunch"],
			);
		}
	});

	it("the highest head a phone confirmed stays through a restore, a cleared cache and a session that ended", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		for (const title of ["One", "Two"]) {
			await buy(w, a, title, "1");
			await a.sync();
		}
		await b.sync();
		const known = await a.store.period.known();
		expect(known?.head).toBe(3);
		await w.restore(backup);
		await a.sync();
		expect(await a.store.period.known()).toEqual(known);
		await a.wipeCache();
		await a.sync();
		expect(await a.store.period.known()).toEqual(known);
	});

	it("a head is raised in turn with the syncs around it, never beside one", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		let running = 0;
		let most = 0;
		a.faults.changes = async (q) => {
			most = Math.max(most, ++running);
			const page = await w.vault.changes(q);
			running--;
			return page;
		};
		const [, , raised] = await Promise.all([
			a.sync(),
			a.sync(),
			a.store.period.raiseHead(),
			a.sync(),
		]);
		expect(raised).toBe(true);
		expect(most).toBe(1);
	});

	it("a raised head makes a receipt already shown out of date, with or without anything to send", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		const before = await a.rows();
		expect(await b.store.period.fits([receipt])).toBe(true);
		expect(await a.store.period.raiseHead()).toBe(true);
		expect(await a.store.period.fits([receipt])).toBe(false);
		expect(await a.rows()).toEqual(before);
		await b.sync();
		expect(await b.store.period.fits([receipt])).toBe(false);
		await buy(w, b, "Taxi", "100");
		expect(await b.store.period.raiseHead()).toBe(true);
		await a.sync();
		expect(await titles(a)).toEqual(["Lunch", "Taxi"]);
		expect((await a.store.period.known())?.head).toBe(3);
		// Not said to be out of date when the server did not take it.
		b.faults.writes = async () => {
			throw new Error("offline");
		};
		expect(await b.store.period.raiseHead()).toBe(false);
	});

	it("what another opener moved on is known when the host asks", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		const task = await a.second();
		expect(await task.period.raiseHead()).toBe(true);
		expect(await a.store.period.fits([receipt])).toBe(false);
		expect((await a.store.period.known())?.head).toBe(2);
	});

	it("a vault that is made takes no period from an old one the server gives, except from the host's own run", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const old = await w.pulled();
		await buy(w, a, "Taxi", "1");
		await a.sync();
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		const ended = await a.store.period.known();
		await w.restore(old);
		await uploadAll(w.baseHost, w.rows);
		const b = await w.fresh();
		expect((await b.store.period.known())?.secret).not.toBe(ended?.secret);
		expect(await b.store.period.fits([receipt])).toBe(false);
		// A run that was cut off goes on in its own period.
		const own = newPeriod(p);
		for (let n = 0; n < 2; n++) {
			await uploadAll(w.baseHost, w.rows, { period: own });
			const c = await w.fresh();
			expect((await c.store.period.known())?.secret).toBe(own);
		}
	});

	it("a head that is damaged is not raised, though the sync is well", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await w.backend.damage(headId(p, w.keys));
		await a.sync();
		expect(await a.sync()).toMatchObject({ status: "ok" });
		expect(await a.store.period.raiseHead()).toBe(false);
	});

	// ── What a receipt knew ─────────────────────────────────────────────────

	it("a phone that knew nothing of a restore turns off: the one that lost uploads in it reads lacking, though the head is higher", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		for (let n = 0; n < 5; n++) {
			await buy(w, b, `Only on B ${n}`, "1");
			await b.sync();
		}
		expect((await b.store.period.known())?.head).toBe(6);
		await w.restore(backup);
		for (let n = 0; n < 7; n++) {
			await buy(w, a, `A ${n}`, "1");
			await a.sync();
		}
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		expect(receipt.head).toBe(8);
		expect(await b.store.period.read([receipt])).toBe("lacking");
		expect(await b.store.period.startOver([receipt])).toBe(false);
		expect((await titles(b)).filter((t) => t.startsWith("Only"))).toHaveLength(
			5,
		);
		// Awake, it sets them aside, and once that is settled A knows of it too.
		await b.sync();
		for (const { id } of await b.issues()) ok(await b.retry(id));
		for (const phone of [b, b, a]) await phone.sync();
		await buy(w, b, "Tea", "1");
		for (const phone of [b, a, b]) await phone.sync();
		const next = (await a.store.period.receiptFor()) as Receipt;
		expect(await b.store.period.read([next])).toBe("whole");
	});

	it("two phones that learned of the same restore: the one turns off at once, without raising the head, and the other follows", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		for (let n = 0; n < 5; n++) {
			await buy(w, a, `x${n}`, "1");
			await a.sync();
		}
		await b.sync();
		await w.restore(backup);
		for (const phone of [a, b]) {
			await phone.sync();
			expect(await phone.store.period.receiptFor()).toBeNull();
			await decideAll(phone);
		}
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		expect(receipt.head).toBe(1);
		expect(await b.store.period.read([receipt])).toBe("whole");
		// Also one that slept through all of it.
		const c = await w.fresh();
		expect(await c.store.period.read([receipt])).toBe("whole");
	});

	it("a phone that slept through a restore reads whole when the one that turns off knew all it knows", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "1");
		await a.sync();
		await b.sync();
		await w.restore(backup);
		await a.sync();
		await decideAll(a);
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		expect(await b.store.period.read([receipt])).toBe("whole");
	});

	it("an open choice after a restore is not passed on as known", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await b.sync();
		await w.restore(backup);
		const d = await w.fresh();
		// A writes on without deciding about the taxi.
		await a.sync();
		for (const title of ["One", "Two", "Three"]) {
			await buy(w, a, title, "1");
			await a.sync();
		}
		expect((await a.issues()).map((i) => i.kind)).toEqual(["set_aside"]);
		await d.sync();
		const early = (await d.store.period.receiptFor()) as Receipt;
		expect(await b.store.period.read([early])).toBe("lacking");
		// Kept and confirmed, it is told with the same sync.
		ok(await a.retry((await a.issues())[0]?.id as string));
		await a.sync();
		await d.sync();
		expect(await titles(d)).toContain("Taxi");
		const late = (await d.store.period.receiptFor()) as Receipt;
		expect(await b.store.period.read([late])).toBe("whole");
	});

	it("a phone with a cleared cache does not vouch for rows it did not pull since", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await b.sync();
		await w.restore(backup);
		await a.wipeCache();
		await a.sync();
		await decideAll(a);
		await a.sync();
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		expect(receipt.head).toBe(1);
		expect(await b.store.period.read([receipt])).toBe("lacking");
		// For somebody else's receipt it still remembers.
		const fresh = await w.fresh();
		const theirs = (await fresh.store.period.receiptFor()) as Receipt;
		expect(await a.store.period.read([theirs])).toBe("lacking");
	});

	it("with 34 names in a period, whoever knows one that a receipt has no room for is asked: awake or asleep, its own receipt too", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await b.sync();
		// A phone after another is new, writes once and is gone.
		const awake = await w.fresh();
		let uploads = 0;
		awake.faults.writes = async (batch) => {
			uploads++;
			return w.vault.writes(batch);
		};
		for (let n = 0; n < 33; n++) {
			const guest = await w.fresh();
			await buy(w, guest, `Guest ${n}`, "1");
			await guest.sync();
			await awake.sync();
		}
		const receipt = (await awake.store.period.receiptFor()) as Receipt;
		expect(receipt.knows).toHaveLength(1419);
		for (const phone of [awake, b])
			expect(await phone.store.period.read([receipt])).toBe("lacking");
		// The newest 32 names are the ones it has.
		const last = await w.fresh();
		expect(await last.store.period.read([receipt])).toBe("whole");
		const theirs = (await last.store.period.receiptFor()) as Receipt;
		expect(await awake.store.period.read([theirs])).toBe("lacking");
		// Awake again B knows all the same: what it knew it does not forget.
		await b.sync();
		expect(await b.store.period.read([theirs])).toBe("lacking");
		expect(await b.store.period.fits([theirs], { without: true })).toBe(true);
		// Nor without its cache, whose head has 32 names.
		await b.wipeCache();
		await b.sync();
		expect(await b.store.period.read([theirs])).toBe("lacking");
		// Nobody writes a head again and again for what it has no room for.
		await awake.sync();
		expect(uploads).toBe(0);
		// A's own name fell out: it goes on under another one, as after a restore.
		const nameOf = async () =>
			JSON.parse((await a.actions.get("vault")) ?? "{}").writer;
		const before = await nameOf();
		await a.sync();
		const after = await nameOf();
		expect(after).not.toBe(before);
		await a.sync();
		expect(await nameOf()).toBe(after);
	}, 60_000);

	it("an upload without an answer that the phone which ended the period knew of is not sent again, and only that", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const early = (await a.store.period.receiptFor()) as Receipt;
		await buy(w, b, "Taxi", "100");
		b.faults.writes = async (batch) => {
			b.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await b.sync();
		b.faults.changes = async () => {
			throw new Error("offline");
		};
		await buy(w, b, "Tea", "1");
		await a.sync();
		const late = (await a.store.period.receiptFor()) as Receipt;
		const waiting = () => countUnsent(b.actions);
		expect(await waiting()).toBe(2);
		// One that did not know of it, one of somebody else, and none.
		const strange = { ...late, tag: newPeriod(p) };
		for (const receipts of [[early], [strange], []]) {
			await b.store.period.settleKnown(receipts);
			expect(await waiting()).toBe(2);
		}
		b.lock();
		await b.store.period.settleKnown([early, late]);
		expect(await waiting()).toBe(1);
		await b.restart();
		expect(await waiting()).toBe(1);
	});

	it("of two uploads tried on one head the receipt names the one that was stored, whichever is looked at first", async () => {
		const seen = new Set<number>();
		while (seen.size < 2) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const offline = async () => {
				throw new Error("offline");
			};
			// The first never came. The second held the tea too, and did.
			await buy(w, b, "Taxi", "100");
			b.faults.writes = offline;
			await b.sync();
			await buy(w, b, "Tea", "1");
			b.faults.writes = async (batch) => {
				await w.vault.writes(batch);
				b.faults.changes = offline;
				throw new Error("the connection dropped");
			};
			await b.sync();
			await a.sync();
			expect(await titles(a)).toEqual(["Lunch", "Taxi", "Tea"]);
			// Their names are random, and a phone that starts reads them in that order.
			await b.restart();
			const batches = (await b.actions.entries("batch:")).map(
				([, text]) => JSON.parse(text) as Batch,
			);
			expect(batches.map(({ as }) => as?.count).sort()).toEqual([1, 2]);
			seen.add(batches[0]?.settles.length ?? 0);
			const receipt = (await a.store.period.receiptFor()) as Receipt;
			await b.store.period.settleKnown([receipt]);
			expect(await countUnsent(b.actions)).toBe(0);
		}
	});

	it("a lower number than the receipt counts settles nothing: what became of that try nobody said", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, b, "Taxi", "100");
		b.faults.writes = async () => {
			throw new Error("offline");
		};
		await b.sync();
		const [never] = await b.actions.entries("batch:");
		await buy(w, b, "Tea", "1");
		b.faults.writes = async (batch) => {
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await b.sync();
		await a.sync();
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		// Say the first try had something the second one has not.
		const { key } = await b.store
			.write(w.action("expenses.create", spend(w, "Juice", "3")))
			.then(async () => {
				const last = (await b.actions.entries("action:")).at(-1)?.[1];
				return (JSON.parse(last ?? "{}") as { action: { key: string } }).action;
			});
		const first = JSON.parse(never?.[1] ?? "{}") as Batch;
		const outcome = { ok: true, value: null } as const;
		first.settles.push({ key, outcome });
		await b.actions.set(never?.[0] ?? "", JSON.stringify(first));
		await b.restart();
		await b.store.period.settleKnown([receipt]);
		expect(await countUnsent(b.actions)).toBe(1);
	});

	it("an upload from before the phone took another name is known by the name it went under", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, b, "Taxi", "100");
		b.faults.writes = async (batch) => {
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await b.sync();
		await a.sync();
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		const [entry] = await b.actions.entries("vault");
		const vault = JSON.parse(entry?.[1] ?? "{}");
		const renamed = { ...vault, writer: "another", tried: 0 };
		await b.actions.set("vault", JSON.stringify(renamed));
		await b.restart();
		expect(await countUnsent(b.actions)).toBe(1);
		await b.store.period.settleKnown([receipt]);
		expect(await countUnsent(b.actions)).toBe(0);
	});

	it("no upload gets the number of another one: not after a refusal, a lost answer or a kill, nor from another opener", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const counted: number[] = [];
		const note = async () => {
			for (const [, text] of await a.actions.entries("batch:"))
				counted.push((JSON.parse(text) as Batch).as?.count ?? 0);
		};
		await buy(w, a, "One", "1");
		a.faults.writes = async () => {
			await note();
			throw Object.assign(new Error("down"), { status: 503 });
		};
		await a.sync();
		a.faults.writes = async () => {
			await note();
			throw new Error("the connection dropped");
		};
		await a.sync();
		// Killed once the upload is in the journal, before it leaves.
		const before = (await a.actions.entries("batch:")).length;
		a.faults.nap = async () => {
			if ((await a.actions.entries("batch:")).length === before) return;
			a.faults.nap = undefined;
			await note();
			a.faults.crashIn = 0;
		};
		await expect(a.sync()).rejects.toThrow("stopped");
		await a.restart();
		const task = await a.second();
		a.faults.writes = undefined;
		await task.sync();
		await buy(w, a, "Two", "1");
		a.faults.writes = async (batch) => {
			await note();
			return w.vault.writes(batch);
		};
		await a.sync();
		const last = Math.max(...counted);
		expect(new Set(counted)).toEqual(new Set([1, 2, 3, 5]));
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		expect(last).toBe(5);
		expect(await a.store.period.read([receipt])).toBe("whole");
	});

	it("a phone takes a new name when what is outside of its backups does not say the one it has, before the upload, and none while both agree", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const names = async () => {
			const { writer, tried } = JSON.parse(
				(await a.actions.get("vault")) ?? "{}",
			);
			return { writer, tried, outside: a.outside.name };
		};
		const upload = async () => {
			await buy(w, a, "Tea", "1");
			expect(await a.sync()).toMatchObject({ status: "ok", sent: 1 });
			return names();
		};
		// A phone of an app that kept no name there yet.
		const before = await upload();
		expect(before).toMatchObject({ tried: 1, outside: null });
		a.outside.isKept = true;
		await a.restart();
		const first = await upload();
		expect(first.writer).not.toBe(before.writer);
		expect(first).toMatchObject({ tried: 1, outside: first.writer });
		await a.restart();
		await a.wipeCache();
		await a.sync();
		expect(await upload()).toEqual({ ...first, tried: 2 });
		// Another opener of the same stores goes by the same.
		const task = await a.second();
		await buy(w, a, "Tea", "1");
		await task.sync();
		expect(await names()).toEqual({ ...first, tried: 3 });
		await a.sync();
		for (const other of [null, "of another time"]) {
			const { writer } = await names();
			a.outside.name = other;
			const next = await upload();
			expect(next.writer).not.toBe(writer);
			expect(next).toMatchObject({ tried: 1, outside: next.writer });
		}
		// Killed between the two: the store still has the name of before.
		const { writer } = await names();
		a.outside.name = null;
		await buy(w, a, "Tea", "1");
		a.faults.nap = async () => {
			if (a.outside.name === null) return;
			a.faults.nap = undefined;
			a.faults.crashIn = 0;
		};
		await expect(a.sync()).rejects.toThrow("stopped");
		expect((await names()).writer).toBe(writer);
		expect(a.outside.name).not.toBe(writer);
		await a.restart();
		await a.sync();
		const last = await names();
		expect([writer, a.outside.name]).not.toContain(undefined);
		expect(last.writer).not.toBe(writer);
		expect(last).toMatchObject({ tried: 1, outside: last.writer });
	});

	it("a name nobody can read or write outside of the backups stops the upload, and loses nothing", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const uploads: unknown[] = [];
		a.faults.writes = async (batch) => {
			uploads.push(batch);
			return w.vault.writes(batch);
		};
		a.outside.isKept = true;
		await a.restart();
		// The first name, which is written there, and then one that is looked at.
		for (const title of ["Taxi", "Tea"]) {
			await buy(w, a, title, "100");
			a.outside.isBroken = true;
			await expect(a.sync()).rejects.toThrow("outside");
			expect(uploads).toEqual([]);
			a.outside.isBroken = false;
			expect(await a.sync()).toMatchObject({ status: "ok", sent: 1 });
			uploads.length = 0;
		}
	});

	it("a phone without any account key reads whole, lacking and incomplete", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, a, "Taxi", "100");
		await a.sync();
		const early = (await a.store.period.receiptFor()) as Receipt;
		await buy(w, b, "Tea", "1");
		await b.sync();
		await a.sync();
		const late = (await a.store.period.receiptFor()) as Receipt;
		// It knew everything, and says itself that records were lost.
		const said = withKnows(
			secretOf(await a.store.period.known()),
			w.userId,
			9,
			late.knows,
			"turned-off-incomplete",
		);
		// The session ended, and a reset deleted the key set.
		b.lock();
		for (const start of [() => b.restart(), () => b.wipeCache()]) {
			await start();
			expect(await b.store.period.read([early])).toBe("lacking");
			expect(await b.store.period.read([late, early])).toBe("whole");
			expect(await b.store.period.read([said])).toBe("incomplete");
			expect(await b.store.period.read([early, said])).toBe("incomplete");
			expect(await b.store.period.fits([said, early])).toBe(false);
			// Either only where the person said yes to it.
			for (const one of [said, early])
				expect(await b.store.period.fits([one], { without: true })).toBe(true);
			expect(await b.store.period.read([])).toBeNull();
		}
	});

	it("a head is raised by one upload after a restore, however far it went back", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		for (let n = 0; n < 6; n++) {
			await buy(w, a, `x${n}`, "1");
			await a.sync();
		}
		await w.restore(backup);
		await a.sync();
		await decideAll(a);
		const shown = (await a.store.period.receiptFor()) as Receipt;
		let uploads = 0;
		a.faults.writes = async (batch) => {
			uploads++;
			return w.vault.writes(batch);
		};
		expect(await a.store.period.raiseHead()).toBe(true);
		expect(uploads).toBe(1);
		expect(await a.store.period.fits([shown])).toBe(false);
		const next = (await a.store.period.receiptFor()) as Receipt;
		expect(await a.store.period.fits([next])).toBe(true);
	});

	it("an upload only another phone saw before the server lost it is not taken for the same one sent again", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "100");
		a.faults.writes = async (batch) => {
			a.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await a.sync();
		await b.sync();
		await w.restore(backup);
		// A never knew that it was stored.
		await a.sync();
		const c = await w.fresh();
		expect(await titles(c)).toContain("Taxi");
		const receipt = (await c.store.period.receiptFor()) as Receipt;
		expect(await b.store.period.read([receipt])).toBe("lacking");
		await b.sync();
		expect(await b.issues()).toEqual([]);
		await buy(w, b, "Tea", "1");
		await b.sync();
		await c.sync();
		const next = (await c.store.period.receiptFor()) as Receipt;
		expect(await b.store.period.read([next])).toBe("whole");
	});

	it("rows taken in under a head this phone could not read are not let go of on a receipt that does not know them", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await w.backend.damage(headId(p, w.keys));
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await titles(b)).toContain("Taxi");
		await w.restore(backup);
		const c = await w.fresh();
		const receipt = (await c.store.period.receiptFor()) as Receipt;
		expect(await b.store.period.read([receipt])).toBe("incomplete");
		await b.restart();
		expect(await b.store.period.read([receipt])).toBe("incomplete");
		// With a head that accounts for them it knows again what it has.
		await b.sync();
		await decideAll(b);
		await b.sync();
		expect(await b.store.period.read([receipt])).toBe("whole");
	});

	it("records the server went back on in a vault that does not add up are not passed on as known either", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await b.sync();
		// Restored, and one record held back from A: nothing is set aside yet.
		const red = recordId(p, w.keys, "Category", w.id.red);
		await w.restore(backup);
		// Another phone went on from there, past the head A knows.
		const c = await w.fresh();
		for (const title of ["One", "Two"]) {
			await buy(w, c, title, "1");
			await c.sync();
		}
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== red) };
		};
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await kinds(a)).toContain("missing");
		ok(await a.do("categories.update", { id: w.id.blue, name: "Azul" }));
		expect(await a.sync()).toMatchObject({ sent: 1 });
		await c.sync();
		const receipt = (await c.store.period.receiptFor()) as Receipt;
		expect(await titles(c)).toEqual(["Lunch", "One", "Two"]);
		expect(await b.store.period.read([receipt])).toBe("lacking");
	});

	it("a phone whose cache was cleared before a restore does not count on under the name of what it lost", async () => {
		const w = await newWorld();
		const [a, c] = await w.phones(2);
		const b = await w.fresh();
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await c.sync();
		await w.restore(backup);
		await a.wipeCache();
		// B, which never saw the taxi, goes on past the head A remembers.
		for (const title of ["B1", "B2"]) {
			await buy(w, b, title, "1");
			await b.sync();
		}
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		await buy(w, a, "A2", "1");
		await a.sync();
		await b.sync();
		for (const phone of [a, b]) {
			const receipt = (await phone.store.period.receiptFor()) as Receipt;
			expect(await c.store.period.read([receipt])).toBe("lacking");
			expect(await c.store.period.startOver([receipt])).toBe(false);
		}
		expect(await titles(c)).toContain("Taxi");
	});

	it("once everything a restore lost is decided, one upload tells the others, so they read whole without another write", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await b.sync();
		await w.restore(backup);
		await a.sync();
		let uploads = 0;
		a.faults.writes = async (batch) => {
			uploads++;
			return w.vault.writes(batch);
		};
		await a.sync();
		expect(uploads).toBe(0);
		await decideAll(a);
		for (let n = 0; n < 3; n++) await a.sync();
		expect(uploads).toBe(1);
		const d = await w.fresh();
		const receipt = (await d.store.period.receiptFor()) as Receipt;
		expect(await b.store.period.read([receipt])).toBe("whole");
	});

	it("nobody vouches for an upload with a record in it that this phone never read, also once a restore took it", async () => {
		for (const how of ["not read", "an older copy put back"]) {
			const w = await newWorld();
			const [a, c] = await w.phones(2);
			const backup = await w.pulled();
			const bought = await buy(w, c, "Taxi", "100");
			const { id: taxi } = bought.expense as { id: string };
			ok(await c.do("categories.update", { id: w.id.red, name: "Rojo" }));
			await c.sync();
			const [table, id] =
				how === "not read" ? ["Expense", taxi] : ["Category", w.id.red];
			await w.backend.damage(recordId(p, w.keys, table, id));
			for (let n = 0; n < 2; n++) await a.sync();
			expect((await a.issues()).length, how).toBe(how === "not read" ? 1 : 0);
			await w.restore(backup);
			await a.sync();
			for (const issue of await a.issues()) await a.discard(issue.id);
			for (let n = 0; n < 2; n++) await a.sync();
			const receipt = (await a.store.period.receiptFor()) as Receipt;
			expect(receipt, how).not.toBeNull();
			expect(await c.store.period.read([receipt]), how).toBe("lacking");
		}
	});

	it("a phone that cannot read one record still raises the head, and needs of others what it took in", async () => {
		const w = await newWorld();
		const [a, c] = await w.phones(2);
		const backup = await w.pulled();
		const bought = await buy(w, c, "Taxi", "100");
		const { id: taxi } = bought.expense as { id: string };
		await buy(w, c, "Tea", "5");
		await c.sync();
		await w.backend.damage(recordId(p, w.keys, "Expense", taxi));
		await a.sync();
		expect(await a.issues()).toMatchObject([{ kind: "altered" }]);
		expect(await a.store.period.raiseHead()).toBe(true);
		await w.restore(backup);
		const d = await w.fresh();
		const receipt = (await d.store.period.receiptFor()) as Receipt;
		expect(await a.store.period.read([receipt])).toBe("lacking");
	});
}
