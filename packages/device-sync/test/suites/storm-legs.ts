/**
 * Random rounds in which a leg and its entry part, which the other rounds hardly
 * reach: a deletion that comes back without the one of its leg, and an entry that
 * goes back over its deletion or by the undo of it, with a balance typed or called right in between, a
 * vault that proves nothing for a while, a connection that drops after the first
 * upload, a cleared cache, and somebody's change of the entry.
 *
 * By hand, from what the person did alone: a balance is what they typed last, or
 * what it was with the entries that are there. Whatever else a phone shows, it asks
 * about. The checks of every other round run beside that (storm.ts).
 */
import { recordId } from "../../src/records";
import type { SealedRow } from "../world";
import { type Phone, p } from "../world";
import {
	act,
	backUp,
	clearCache,
	decide,
	note,
	openRound,
	otherThan,
	putBack,
	type Round,
	type Saved,
	sync,
	verdict,
} from "./storm";

type Row = SealedRow["row"];
const rowsIn = async (phone: Phone, table: string): Promise<Row[]> =>
	Object.values(await phone.rows()).flatMap((x) =>
		x.table === table ? [x.row] : [],
	);
const balanceIn = async (phone: Phone, id: string) =>
	(await rowsIn(phone, "AssetAccount")).find((x) => x.id === id)?.balance;
const shows = async (phone: Phone, { id }: Saved) =>
	(await rowsIn(phone, "Expense")).some((x) => x.id === id);
/** What the legs of an entry move. */
const legsOf = async (phone: Phone, { id }: Saved) =>
	(await rowsIn(phone, "AccountLeg"))
		.filter((x) => x.expenseId === id)
		.map((x) => Number(x.amount));
const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);
const syncAll = async (r: Round, times = 3) => {
	for (let n = 0; n < times; n++)
		for (const phone of r.phones) await sync(r, phone);
};

/** What the person did to the account of one entry. */
interface Scene {
	one: Saved;
	account: string;
	/** The balance without the entry. */
	without: number;
	/** The last one somebody typed, or called right. */
	said?: number;
	/** Some phone asked about it at some time. */
	isAsked?: true;
}

async function isAsked(r: Round, scene: Scene, phone: Phone) {
	const isOn = (await phone.issues()).some(
		(i) => i.kind === "check_balance" && i.account.id === scene.account,
	);
	if (!isOn) return false;
	r.asked.add(scene.account);
	scene.isAsked = true;
	return true;
}

/** The person types what cash holds; it settles any question on it. */
async function type(r: Round, scene: Scene, by: Phone, balance: number) {
	await isAsked(r, scene, by);
	r.balances.typed(by, scene.account);
	const input = { id: scene.account, balance: String(balance) };
	const out = await by.store.write(r.w.action("accounts.updateBalance", input));
	note(r, by, `types ${balance}: ${out.ok}`);
	if (out.ok) scene.said = balance;
}
/** Or says that it is right as it is shown, where it is asked about. */
async function callRight(r: Round, scene: Scene, by: Phone) {
	const issue = (await by.issues()).find(
		(i) => i.kind === "check_balance" && i.account.id === scene.account,
	);
	if (issue?.kind !== "check_balance") return;
	await isAsked(r, scene, by);
	const accept = await r.balances.wordOn(by, scene.account);
	const { id, kind, seen } = issue;
	const answer = await by.store.discard(id, kind, seen).catch(() => "refused");
	note(r, by, `calls cash right: ${answer}`);
	if (answer !== "done") return;
	accept();
	scene.said = Number(await balanceIn(by, scene.account));
}
const sometimesSpeaks = async (r: Round, scene: Scene, by: Phone) => {
	const { dice: d } = r;
	if (d.chance(0.4)) await type(r, scene, by, 500 + d.below(1000));
	else if (d.chance(0.5)) await callRight(r, scene, by);
};

/** Does something to the entry of the scene. */
async function about(r: Round, { one }: Scene, by: Phone, what: string) {
	r.about = one;
	await act(r, by, undefined, what);
	r.about = undefined;
}
async function hurt(r: Round, id: string, how = {}) {
	await r.w.backend.damage(id, how);
	r.hurt.add(id);
	note(r, null, `damaged ${id.slice(0, 4)} ${Object.keys(how)}`);
}
const entryOf = ({ w }: Round, { one }: Scene) =>
	recordId(p, w.keys, "Expense", one.id);

/** For as long as `work` takes, a server holds a record back: nothing proves the vault. */
async function inDoubt(r: Round, by: Phone, work: () => Promise<void>) {
	const { w } = r;
	const { changes } = by.faults;
	const red = recordId(p, w.keys, "Category", w.id.red);
	by.faults.changes = async (q) => {
		const page = await w.vault.changes(q);
		return { ...page, records: page.records.filter(({ id }) => id !== red) };
	};
	await clearCache(r, by);
	for (let n = 0; n < 3; n++) await sync(r, by);
	await work();
	by.faults.changes = changes;
	for (const { id, kind } of await by.issues())
		if (kind === "withheld") await by.store.retry(id, kind);
}

/** The deletion of the entry comes back over a damaged one, and its leg is there. */
async function leftBehind(r: Round, scene: Scene, by: Phone) {
	const { dice: d } = r;
	const isKey = d.chance(0.3);
	const whole = await backUp(r);
	await hurt(r, entryOf(r, scene), isKey ? { key: true } : {});
	const backup = await backUp(r);
	// Deleted over a record that can be read: this damage would be in the way.
	if (isKey) await putBack(r, whole);
	await sync(r, by);
	await about(r, scene, by, "delete");
	for (let n = 0; n < 2; n++) await sync(r, by);
	await putBack(r, backup);
	const speaks = async () => {
		await sometimesSpeaks(r, scene, by);
		await sync(r, by);
	};
	if (d.chance(0.4)) {
		// Its own copies are gone with the cache, so only the other phone has any.
		await sync(r, by);
		await inDoubt(r, by, speaks);
	} else if (d.chance(0.5)) await speaks();
	await sync(r, by);
}
/** The entry goes back over its damaged deletion, and the connection may drop before its leg does. */
async function goneBack(r: Round, scene: Scene, by: Phone) {
	const { dice: d } = r;
	const other = otherThan(r, by);
	await about(r, scene, by, "delete");
	await sync(r, by);
	// Whoever deleted it would do so again.
	await clearCache(r, by);
	if (d.chance(0.3)) {
		const leg = (await rowsIn(other, "AccountLeg")).find(
			(x) => x.expenseId === scene.one.id,
		);
		await hurt(r, recordId(p, r.w.keys, "AccountLeg", String(leg?.id)));
	}
	await hurt(r, entryOf(r, scene));
	const { writes } = other.faults;
	let left = d.pick([1, 1, 2, 99]);
	other.faults.writes = async (batch) => {
		if (left-- <= 0) throw new Error("offline");
		return r.w.vault.writes(batch);
	};
	await sync(r, other);
	other.faults.writes = writes;
	if (d.chance(0.3)) await clearCache(r, other);
	await sync(r, by);
	if ((await shows(by, scene.one)) && d.chance(0.4))
		await about(r, scene, by, "edit");
	if (d.chance(0.4)) await sometimesSpeaks(r, scene, by);
	await sync(r, by);
}
/** The entry was given up with its leg left behind, and then its deletion is undone. */
async function undone(r: Round, scene: Scene, by: Phone) {
	const { dice: d } = r;
	const entry = entryOf(r, scene);
	const backup = await backUp(r);
	await about(r, scene, by, "delete");
	await sync(r, by);
	await putBack(r, backup);
	if (d.chance(0.5)) await sync(r, by);
	await hurt(r, entry);
	await clearCache(r, by);
	await sync(r, by);
	for (const { id, kind } of await by.issues())
		if (id === entry) await by.store.discard(id, kind).catch(() => {});
	await sync(r, by);
	if (d.chance(0.4)) await sometimesSpeaks(r, scene, by);
	await about(r, scene, by, "undo");
	await sync(r, by);
}

/** What is wrong at the end of a scene, or null: a phone shows something nobody did, and asks nothing. */
async function wrongIn(r: Round, scene: Scene): Promise<string | null> {
	const { one, account, without, said } = scene;
	for (const phone of [...r.phones, await r.w.fresh()]) {
		const holds = Number(await balanceIn(phone, account));
		const asks = await isAsked(r, scene, phone);
		// What a person said stays, whatever leg goes or comes, also under a question.
		if (said !== undefined && holds !== said)
			return `shows ${holds}, and the person said ${said}`;
		if (asks) continue;
		// The person is asked about the entry itself, and its leg waits for that.
		const entry = entryOf(r, scene);
		if ((await phone.issues()).some((i) => i.id === entry)) continue;
		const isThere = await shows(phone, one);
		const legs = (await legsOf(phone, one)).join();
		const right = said ?? without - (isThere ? Number(one.amount) : 0);
		if (holds !== right)
			return `shows ${holds} and not ${right}, and asks nothing`;
		// Once a person said what is right, no leg has to say it any more.
		if (said === undefined && legs !== (isThere ? `-${one.amount}` : ""))
			return `has legs of ${legs || "nothing"} for ${isThere ? one.amount : "no entry"}, and asks nothing`;
	}
	return null;
}

async function scene(r: Round): Promise<string | null> {
	const { dice: d, w } = r;
	const by = d.pick(r.phones);
	await syncAll(r);
	const account = w.id.cash;
	for (const phone of r.phones) {
		// What was refused stays in the list, and says nothing of a balance.
		const { kind } =
			(await phone.issues()).find((i) => i.kind !== "refused") ?? {};
		if (kind) return `${kind} is listed before a scene`;
	}
	const without = Number(await balanceIn(by, account));
	const before = new Set(r.saved.keys());
	const isMore = r.opened.length;
	await act(r, otherThan(r, by), undefined, "expense");
	const one = [...r.saved.values()].find(({ id }) => !before.has(id));
	if (!one || isMore !== r.opened.length) return null;
	await syncAll(r);
	const now: Scene = { one, account, without };
	const happens = d.pick([leftBehind, goneBack, undone]);
	await happens(r, now, by);
	await syncAll(r);
	const wrong = await wrongIn(r, now);
	if (wrong) return wrong;
	// The deletion went back by itself, and the leg after it. A balance typed before
	// that was sent goes out in the same upload, and is the answer already.
	const isUnread = (await by.issues()).some((i) => i.id === entryOf(r, now));
	const isGone = !(await shows(by, one)) && !isUnread;
	const isTold = now.isAsked || now.said !== undefined;
	if (happens === leftBehind && isGone && !isTold)
		return "took a leg out by itself, and never asked";
	// Whatever waits for a word gets it: a damaged record goes back, or is given up,
	// and what a restore took is kept or let go. The balance is asked about at last.
	// A nonce that is gone may make the server's head an older one, which is taken.
	const kinds = ["unreadable", "altered", "set_aside"] as const;
	for (const keeps of [0.5, 0.5, 0])
		for (const only of r.raised ? (["older", ...kinds] as const) : kinds) {
			r.only = only;
			for (const phone of r.phones) {
				await sync(r, phone);
				const had = await legsOf(phone, one);
				await decide(r, phone, keeps);
				await sync(r, phone);
				// What a person keeps moves the money, also after they typed a balance.
				if (now.said !== undefined && only === "set_aside")
					now.said += sum(await legsOf(phone, one)) - sum(had);
			}
			await syncAll(r, 2);
			const wrong = await wrongIn(r, now);
			if (wrong) return wrong;
		}
	if (await isAsked(r, now, by)) await type(r, now, by, 1000);
	await syncAll(r);
	return wrongIn(r, now);
}

export async function legsRound(
	seed: number,
): Promise<{ wrong: string | null; log: string[]; asked: number }> {
	const { r } = await openRound(seed);
	r.calm = true;
	r.rots = true;
	let asked = 0;
	const done = (wrong: string | null) => ({ wrong, log: r.log, asked });
	try {
		for (let n = 2 + r.dice.below(3); n > 0; n--) {
			const wrong = await scene(r);
			if (r.asked.size > 0) asked++;
			if (wrong) return done(wrong);
			note(r, null, "a scene is over");
		}
		return done(await verdict(r));
	} catch (error) {
		return done(`threw ${(error as Error).stack}`);
	}
}
