/**
 * Random ends of a protection period (docs/roadmap/plan-content-binding.md, X6).
 * One phone turns protection off while the other has changes that were not sent
 * or that nobody else heard of, or half a first pull. It stays off, or goes on
 * again with the same keys or with new ones, once or several times before that
 * phone is opened. Then its person takes the ways out the app offers, in any
 * order, and the app may stop at any step.
 *
 * What must hold after every step, by content: whatever a phone held is on the
 * server's side, is listed, or is still held; an unsent change is still there;
 * and nothing is listed that the server has as it is.
 */
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { canonicalJson } from "@retrospend/crypto";
import type { Batch } from "../../src/action-log";
import type { Aside } from "../../src/aside";
import { newPeriod } from "../../src/period";
import { openWire, type Payload, placeOf, recordId } from "../../src/records";
import type { Accepted, Receipt } from "../../src/types";
import { type Phone, p } from "../world";
import { rowsOf } from "./end-period";
import {
	act,
	type Backup,
	backUp,
	halfIn,
	happen,
	note,
	openRound,
	type Round,
	type Saved,
	start,
	survives,
} from "./storm";
import {
	contentOf,
	createBalances,
	createLineage,
	createWatch,
	legsAstrayOn,
	MADE_AGAIN,
} from "./storm-model";

/** Something a phone held, by the row it is about. */
interface Owed {
	place: string;
	had: Payload;
	/** The period it was held in first. */
	period: number;
	/** Whoever ended that period had it, or changed it since. */
	isKnown?: true;
	/** It came with a first pull that never ended, and was shown to nobody or, as `headless`, under a head nobody can read. */
	half?: "cut_off" | "headless";
}
/** What a phone could say of itself, read from its stores: its period, and every upload it ever knew of in it. */
interface Facts {
	secret?: string;
	knows: Record<string, number>;
	half?: Owed["half"];
}
type Book = Awaited<ReturnType<typeof openRound>>["book"];
/** What the server has of each row: in the vault, or in the clear. */
type Side = ReadonlyMap<string, Payload>;

interface Ends {
	r: Round;
	book: Book;
	owed: Map<Phone, Map<string, Owed>>;
	/** What the person decided about on a phone, which may hold it for as long as its period is not left. */
	decided: Map<Phone, Set<string>>;
	/** Which period it is: one more each time protection is turned off. */
	period: number;
	/** The rows in the clear, while protection is off. */
	clear: WireRecord[] | null;
	facts: Map<Phone, Facts>;
	/** Every end of a period: which one, and what the phone that ended it knew. */
	ends: Facts[];
	/** Listed, and in an upload of the phone's own that it did not see stored yet: looked at once it did. */
	unseen: Map<Phone, Set<string>>;
	/** The change that made an expense or a transfer, also of one that a restore took. */
	madeBy: Map<string, string>;
	/** The person took the server's word on this phone, and it forgot the account. */
	isOut: Set<Phone>;
	/** What was reached, so that a run that never gets anywhere is seen. */
	reached: Map<string, number>;
}

const nameIn = (payload: Payload): string | null => {
	const place = placeOf(payload);
	return place && `${place.table}:${place.rowId}`;
};
const reach = (e: Ends, what: string) =>
	void e.reached.set(what, (e.reached.get(what) ?? 0) + 1);

/** Every row and deletion in the phone's cache, whatever state its pull is in. */
async function heldOn(phone: Phone): Promise<Map<string, Payload>> {
	const out = new Map<string, Payload>();
	for (const [, text] of await phone.cache().entries("record:")) {
		const { p: now, had } = JSON.parse(text);
		const payload = (had?.p ?? now) as Payload | null;
		const name = payload && nameIn(payload);
		if (name && !payload.givenUp && !MADE_AGAIN.includes(payload.table))
			out.set(name, payload);
	}
	return out;
}
async function sideOf(e: Ends): Promise<Side> {
	const { w } = e.r;
	const payloads = e.clear
		? e.clear.map(({ table, row }) => ({ table, row }) as unknown as Payload)
		: (await w.pulled()).flatMap((wire) => {
				const opened = openWire(p, w.keys, wire);
				return "payload" in opened ? [opened.payload] : [];
			});
	return new Map(
		payloads.flatMap((one): [string, Payload][] => {
			const name = nameIn(one);
			return name ? [[name, one]] : [];
		}),
	);
}
const asidesOn = async (phone: Phone) =>
	(await phone.actions.entries("aside:")).map(
		([, text]) => JSON.parse(text) as Aside,
	);
const listedOn = async (phone: Phone) =>
	(await asidesOn(phone)).flatMap(({ rows }) => rows);
type Listed = Awaited<ReturnType<typeof listedOn>>[number];
const saysOf = ({ table, mine }: Listed): string =>
	contentOf(mine && ({ table, row: mine } as Payload));
const placeIn = ({ table, rowId }: Listed) => `${table}:${rowId}`;
const isAllIn = (rows: readonly Listed[], others: readonly Listed[]) =>
	rows.every((x) =>
		others.some(
			(y) =>
				placeIn(x) === placeIn(y) &&
				x.change === y.change &&
				saysOf(x) === saysOf(y),
		),
	);

const idOf = ({ w }: Round, place: string) => {
	const [table = "", rowId = ""] = place.split(/:(.*)/);
	return recordId(p, w.keys, table, rowId);
};
const sayOf = ({ place, had }: Owed) =>
	`${place.slice(0, 24)} ${had.row ? contentOf(had).slice(0, 160) : "a deletion"}`;

async function factsOf(e: Ends, phone: Phone): Promise<Facts> {
	const [feed] = await phone.cache().entries("feed");
	const now = feed ? JSON.parse(feed[1]) : { complete: false };
	const vault = JSON.parse((await phone.actions.get("vault")) ?? "{}");
	const before = e.facts.get(phone);
	const isSame = before?.secret === vault.period;
	const knows: Record<string, number> = { ...(isSame && before?.knows) };
	// Remembered here for as long as the period lasts, whatever the phone forgets.
	for (const known of [vault.knows, vault.period && now.knows])
		for (const [writer, count] of Object.entries(known ?? {}))
			knows[writer] = Math.max(knows[writer] ?? 0, Number(count));
	const isHalf = !now.complete && (await heldOn(phone)).size > 0;
	return {
		...(vault.period && { secret: vault.period }),
		knows,
		...(isHalf && { half: now.partial ? "headless" : "cut_off" }),
	};
}
/**
 * What the ends of a phone's period say of half a first pull. Pages nobody was
 * shown are the server's: they go with an end that covers every upload the phone
 * knew of, or when it knew no period. Rows that were shown are its own. A
 * restore lets go of both: half an expense may be among them.
 */
function wordOn(e: Ends, was: Facts | undefined, isSync: boolean) {
	const ends = e.ends.filter((x) => was?.secret && x.secret === was.secret);
	const isCovered =
		!was?.secret ||
		ends.some(({ knows }) =>
			Object.entries(was.knows).every(([w, n]) => (knows[w] ?? 0) >= n),
		);
	const isRestore = isSync && ends.length === 0;
	return {
		isCovered,
		mayGo: (half: Owed["half"]) =>
			half !== undefined && (isRestore || (half === "cut_off" && isCovered)),
	};
}

/** The rows an unsent Keep of this phone puts back, with when the person said so. */
async function keptOn(phone: Phone): Promise<Map<string, string>> {
	const all = (await phone.actions.entries("action:")).flatMap(([, text]) => {
		const { action, sentAt } = JSON.parse(text);
		if (sentAt || action?.route.join(".") !== "sync.keep") return [];
		const rows = action.input.rows as Listed[];
		return rows
			.filter(({ change }) => change === "added")
			.map((row): [string, string] => [placeIn(row), action.at]);
	});
	return new Map(all);
}
/** The records in the uploads this phone did not see stored yet. */
const sentBy = async (phone: Phone): Promise<Set<string>> =>
	new Set(
		(await phone.actions.entries("batch:")).flatMap(([, text]) =>
			Object.keys(JSON.parse(text).wrote),
		),
	);

/** What the phone holds by now is owed to it from here on. */
async function noteHeld(e: Ends, phone: Phone): Promise<Map<string, Payload>> {
	const held = await heldOn(phone);
	const facts = await factsOf(e, phone);
	e.facts.set(phone, facts);
	const { half } = facts;
	const kept = await keptOn(phone);
	const mine = e.owed.get(phone) ?? new Map<string, Owed>();
	e.owed.set(phone, mine);
	for (const [place, had] of held) {
		const name = `${place}:${contentOf(had)}`;
		const one = mine.get(name);
		// The person wants the row back since: its deletion is not owed any more.
		const { row: goneAt = "" } = (had.times ?? {}) as { row?: string };
		if (!one && !had.row && (kept.get(place) ?? "") > goneAt) continue;
		// The pull went on to its end, or the rows were kept for the next vault.
		if (one && !half) delete one.half;
		if (!mine.has(name) && !e.decided.get(phone)?.has(name))
			mine.set(name, {
				place,
				had,
				period: e.period,
				...(half && { half }),
			});
	}
	return held;
}

/** After every step. `before`: what was listed before it. `isSync`: it was a sync. */
async function check(
	e: Ends,
	phone: Phone,
	before: readonly Listed[],
	isSync = false,
) {
	const { r } = e;
	const was = e.facts.get(phone);
	const word = wordOn(e, was, isSync);
	const held = await noteHeld(e, phone);
	const side = await sideOf(e);
	const listed = await listedOn(phone);
	const mine = e.owed.get(phone) as Map<string, Owed>;
	const unsent = new Set(await waitingOn(phone));
	for (const { id, key } of r.saved.values()) e.madeBy.set(id, key);
	for (const [name, one] of mine) {
		const { place, had, isKnown, period } = one;
		const now = held.get(place);
		if (now && contentOf(now) === contentOf(had)) continue;
		if (
			listed.some((x) => placeIn(x) === place && saysOf(x) === contentOf(had))
		)
			continue;
		const theirs = side.get(place);
		const id = idOf(r, place);
		const isThere =
			contentOf(theirs) === contentOf(had) ||
			(!!theirs && r.lineage.knew(id, had, theirs)) ||
			// In the period it is of, the later change of a field stands.
			(period === e.period && r.lineage.covers(id, had, theirs));
		// Its app died before it noted that the change was stored, so it is sent again.
		const { id: rowId, expenseId, transferId } = (had.row ?? {}) as Payload;
		const madeBy = e.madeBy.get(String(expenseId ?? transferId ?? rowId));
		const isSentAgain = !!one.half && !!madeBy && unsent.has(madeBy);
		if (!isKnown && !isThere && !isSentAgain && !word.mayGo(one.half))
			throw new Error(
				`Phone ${r.phones.indexOf(phone)}: gone without a word: ${sayOf(one)}`,
			);
		mine.delete(name);
	}
	const unseen = e.unseen.get(phone) ?? new Set<string>();
	const known = new Set(
		before.map((x) => placeIn(x) + saysOf(x)).filter((x) => !unseen.has(x)),
	);
	const fault = (what: string) => {
		throw new Error(`Phone ${r.phones.indexOf(phone)}: ${what}`);
	};
	if (was?.half === "cut_off" && word.isCovered)
		for (const row of listed)
			if (!known.has(placeIn(row) + saysOf(row)))
				fault(`listed, and only half a pull had it: ${placeIn(row)}`);
	const choices = (await asidesOn(phone)).filter((x) => x.ended && !x.undone);
	for (const one of choices)
		for (const other of choices)
			if (one !== other && isAllIn(one.rows, other.rows))
				fault(`listed twice: ${one.rows.map(placeIn)}`);
	const sent = await sentBy(phone);
	const waits = new Set<string>();
	e.unseen.set(phone, waits);
	for (const row of listed) {
		const name = placeIn(row) + saysOf(row);
		if (known.has(name) || row.brought) continue;
		if (contentOf(side.get(placeIn(row))) !== saysOf(row)) continue;
		if (sent.has(idOf(r, placeIn(row)))) waits.add(name);
		else
			throw new Error(
				`Phone ${r.phones.indexOf(phone)}: listed, and the server has it: ${row.change} ${placeIn(row)}`,
			);
	}
}

/** The writes on this phone that were not sent. */
async function waitingOn(phone: Phone): Promise<string[]> {
	return (await phone.actions.entries("action:")).flatMap(([, text]) => {
		const { action, sentAt, gone } = JSON.parse(text);
		return action && !sentAt && gone === undefined ? [action.key] : [];
	});
}

/** The changes in an upload that the phone's own head names, and whose rows it holds: sent, whether it noted that before the app died or not. */
async function takenInOn(phone: Phone): Promise<Set<string>> {
	const [feed] = await phone.cache().entries("feed");
	const named = Object.values(
		(feed && JSON.parse(feed[1]).head?.payload.phones) ?? {},
	);
	const records = new Map(await phone.cache().entries("record:"));
	const versionOf = (id: string) =>
		JSON.parse(records.get(`record:${id}`) ?? "{}").v ?? 0;
	const uploads = (await phone.actions.entries("batch:"))
		.map(([, text]) => JSON.parse(text) as Batch)
		.filter(
			({ id, wrote }) =>
				named.includes(id) &&
				Object.entries(wrote).every(
					([x, { version }]) => versionOf(x) >= version,
				),
		);
	return new Set(uploads.flatMap((x) => x.settles.map(({ key }) => key)));
}

/** One step of a phone, in which the app may stop; what it held is looked for after it. */
async function step(
	e: Ends,
	phone: Phone,
	what: string,
	work: () => Promise<unknown>,
	/** Whether a waiting change may go to the server in it. */
	sends = false,
): Promise<boolean> {
	const { r } = e;
	const before = await listedOn(phone);
	const taken = await takenInOn(phone);
	const waiting = (await waitingOn(phone)).filter((key) => !taken.has(key));
	const isArmed = !r.calm && r.dice.chance(0.3);
	if (isArmed) phone.faults.crashIn = r.dice.below(24);
	let said: unknown;
	const lives = await survives(async () => {
		said = await work();
	});
	const died = !lives || (isArmed && phone.faults.crashIn === undefined);
	phone.faults.crashIn = undefined;
	note(r, phone, `${what}${died ? ", died" : ""}: ${JSON.stringify(said)}`);
	if (died || (!r.calm && r.dice.chance(0.15))) await start(phone);
	await check(e, phone, before, what === "sync");
	if (!sends) {
		const now = new Set([
			...(await waitingOn(phone)),
			...(await phone.issues()).map(({ id }) => id),
		]);
		const lost = waiting.filter((key) => !now.has(key));
		if (lost.length > 0)
			throw new Error(
				`Phone ${r.phones.indexOf(phone)}: a change is gone after ${what}`,
			);
	}
	return !died;
}

const sync = (e: Ends, phone: Phone) =>
	step(
		e,
		phone,
		"sync",
		async () => {
			const { status, sent, otherPeriod } = await phone.sync();
			return { status, sent, otherPeriod };
		},
		true,
	);

/** A pull that the connection cuts off after some pages. */
async function cutOff(e: Ends, phone: Phone, pages = 1 + e.r.dice.below(4)) {
	const { changes } = phone.faults;
	let left = pages;
	phone.faults.changes = async (q) => {
		if (left-- <= 0) throw new TypeError("Network request failed");
		return e.r.w.vault.changes(q);
	};
	try {
		await sync(e, phone);
	} finally {
		phone.faults.changes = changes;
	}
}

/** The system takes the cache: what only it had cannot come back. */
async function clear(e: Ends, phone: Phone) {
	await phone.wipeCache();
	e.owed.delete(phone);
	note(e.r, phone, "cache cleared");
}

/** The person answers what is listed: that is their word on those rows. */
async function answer(e: Ends, phone: Phone) {
	for (const issue of await phone.issues()) {
		if (issue.kind !== "set_aside" && issue.kind !== "refused") continue;
		const isKept = issue.kind === "set_aside" && e.r.dice.chance(0.5);
		if (issue.kind === "set_aside")
			for (const [name, { place }] of e.owed.get(phone) ?? [])
				if (issue.rows.some((x) => placeIn(x) === place)) {
					e.owed.get(phone)?.delete(name);
					e.decided.set(
						phone,
						(e.decided.get(phone) ?? new Set<string>()).add(name),
					);
				}
		if (isKept) await phone.store.retry(issue.id, issue.kind);
		else await phone.store.discard(issue.id, issue.kind).catch(() => undefined);
		note(e.r, phone, `${isKept ? "keeps" : "drops"} ${issue.kind}`);
	}
}

// ── The other phone ends it ───────────────────────────────────────────────

/** The model of a period: the rows are written anew, and nothing of before says who had seen what. */
function newBook({ r, book }: Ends, rows: readonly WireRecord[], by: Phone) {
	r.lineage = createLineage();
	book.lineage = r.lineage;
	r.watch = createWatch(r.w, r.lineage);
	r.balances = createBalances(r.w);
	const of = (table: string) =>
		rows.flatMap((x) => (x.table === table ? [String(x.row.id)] : []));
	const { cash, bank, red, blue, food, fun, lunch } = r.w.id;
	r.opened = of("AssetAccount")
		.filter((id) => id !== cash && id !== bank)
		.map((id) => ({ id }));
	r.categories = of("Category")
		.filter((id) => id !== red && id !== blue)
		.map((id) => ({ id }));
	r.groups = of("EnvelopeGroup");
	r.envelopes = of("Envelope").filter((id) => id !== food && id !== fun);
	r.typings = [];
	r.keeps = [];
	const one = (id: string): Saved => ({
		key: id,
		id,
		kind: "expense",
		by,
		amount: "0",
		accounts: [],
		undoneBy: [],
		edits: [],
		touched: new Set([by]),
	});
	r.saved = new Map(
		of("Expense")
			.filter((id) => id !== lunch)
			.map((id) => [id, one(id)]),
	);
}

/** What stays on a phone whose account is not protected any more (device-account, `dropAllButRefused`). */
async function forget(phone: Phone) {
	for (const [key, text] of await phone.actions.entries("")) {
		if (key.startsWith("aside:")) continue;
		if (key.startsWith("issue:") && JSON.parse(text).kind === "refused")
			continue;
		await phone.actions.delete(key);
	}
	await phone.wipeCache();
}

/** The other phone uploads, and a restore takes that before anybody else hears of it. */
async function loseUploads(e: Ends, by: Phone, other: Phone) {
	const { r } = e;
	if (e.clear || e.isOut.has(other)) return;
	const before = await listedOn(other);
	const { otherPeriod } = await other.sync();
	await check(e, other, before, true);
	if (otherPeriod || (await other.store.isUnsure())) return;
	const backup = { wires: await r.w.pulled(), server: r.lineage.backup() };
	for (let n = 1 + r.dice.below(3); n > 0; n--) await act(r, other);
	await sync(e, other);
	// The newest come last in the feed: half of them is there when it is cut off.
	if (r.dice.chance(0.3)) {
		await clear(e, other);
		await cutOff(e, other, 1 + r.dice.below(12));
		reach(e, "half a first pull");
	}
	await r.w.restore(backup.wires);
	r.lineage.restored(backup.server);
	note(r, by, "never hears of what a restore took");
}

/** Turns protection off from this phone, which has synced, and leaves what it can vouch for. */
async function turnOff(e: Ends, by: Phone): Promise<boolean> {
	const { r } = e;
	const { w, dice: d } = r;
	for (let n = 0; n < 2; n++) await sync(e, by);
	// One whose app died in a sync does another when it is opened: until then it
	// may not know its period, and nobody could read its receipt (types.ts).
	const before = await listedOn(by);
	await by.sync();
	await check(e, by, before, true);
	const { period } = by.store;
	const [theirs] = (await w.pulled())
		.map((wire) => ({ wire, opened: openWire(p, w.keys, wire) }))
		.filter(({ opened }) => "payload" in opened && opened.payload.phones);
	const whole = d.chance(0.9) ? await period.receiptFor() : null;
	const receipt: Receipt | null = whole ?? (await period.receiptWithout());
	const [feed] = await by.cache().entries("feed");
	const isReady = !!feed && JSON.parse(feed[1]).complete;
	if (!receipt || !isReady || theirs?.wire.version !== receipt.head) {
		note(r, by, "cannot turn it off");
		return false;
	}
	const rows = await rowsOf(w, by);
	const records = await heldOn(by);
	// All that the phone that ends it had seen of what the others hold.
	for (const mine of e.owed.values())
		for (const one of mine.values()) {
			const now = records.get(one.place);
			if (one.period !== e.period || !now) continue;
			if (r.lineage.covers(idOf(r, one.place), one.had, now))
				one.isKnown = true;
		}
	const { half: _, ...facts } = await factsOf(e, by);
	e.ends.push(facts);
	e.clear = rows;
	w.protection.state = "OFF";
	w.protection.receipts.push(receipt);
	await w.restore([]);
	// Its rows are the server's by now, and it has nothing else.
	await forget(by);
	e.owed.delete(by);
	e.isOut.add(by);
	note(r, by, `turns protection off${whole ? "" : ", incomplete"}`);
	// Somebody changes a row on the web, which writes no times.
	const lunch = rows.find((x) => x.row.id === w.id.lunch);
	if (lunch && d.chance(0.3))
		e.clear = rows.map((x) =>
			x === lunch
				? { ...x, row: { ...x.row, title: `web ${d.below(99)}` } }
				: x,
		);
	newBook(e, rows, by);
	e.period++;
	return true;
}

async function turnOn(e: Ends, by: Phone) {
	const { r } = e;
	const { w, dice: d } = r;
	const rows = e.clear as WireRecord[];
	const isNew = d.chance(0.5);
	if (isNew) await w.newKeySet();
	await w.restore([]);
	newBook(e, rows, by);
	e.clear = null;
	await w.upload(rows, newPeriod(p));
	w.protection.state = "ON";
	note(r, by, `turns protection on, with ${isNew ? "new" : "the same"} keys`);
	// Whoever forgot the account starts anew.
	for (const phone of e.isOut) await phone.restart();
	e.isOut.clear();
}

// ── The ways out of the sheet ─────────────────────────────────────────────

const YES: Accepted = { without: true };
/** Of a phone in no period, so that no receipt can be read: the person's password. */
const WORD = { without: true, word: true } as Accepted;

/** Off by now: what the server's rows lack is set aside, and only then the rows go. */
async function goOut(e: Ends, phone: Phone, how: Accepted) {
	const { receipts } = e.r.w.protection;
	const { period } = phone.store;
	let isDone = false;
	const work = async () => {
		if (!(await period.fits(receipts, how))) return "not told";
		if (!(await period.mayGo(receipts, how)))
			await period.keepBeside(e.clear as WireRecord[], receipts, how);
		await period.settleKnown(receipts);
		isDone = await period.mayGo(receipts, how);
		return isDone;
	};
	// An upload that the phone that ended it knew of is settled in it.
	await step(e, phone, `goes out ${Object.keys(how)}`, work, true);
	if (!isDone || !(await phone.store.period.mayGo(receipts, how))) return;
	const before = await listedOn(phone);
	// What waits is sent as an ordinary call first.
	await forget(phone);
	e.isOut.add(phone);
	reach(e, `out by ${Object.keys(how).join("+") || "a whole receipt"}`);
	await check(e, phone, before);
}

/** On again: the phone goes on in the new vault, and what it held waits for the first pull of that. */
const goOver = (e: Ends, phone: Phone, how: Accepted) =>
	step(e, phone, `goes over ${Object.keys(how)}`, async () => {
		const { receipts } = e.r.w.protection;
		const isDone = await phone.store.period.startOver(receipts, how);
		if (isDone) reach(e, "over to the new vault");
		return isDone;
	});

/** What a phone and its person do while the other one ends periods. */
async function live(e: Ends, phone: Phone) {
	const { dice: d } = e.r;
	if (e.isOut.has(phone)) return;
	const what = d.below(12);
	if (what < 3) return act(e.r, phone);
	if (what < 4) return void (await phone.restart());
	if (what < 5 && d.chance(0.7)) {
		await clear(e, phone);
		return cutOff(e, phone);
	}
	if (e.clear) return goOut(e, phone, d.pick([{}, YES, YES, WORD]));
	if (what < 7) return cutOff(e, phone);
	if (what < 10) return void (await sync(e, phone));
	if (what < 11 && d.chance(0.3)) return answer(e, phone);
	return void (await goOver(e, phone, d.pick([{}, YES, YES])));
}

/** One round: a few ordinary days, and then ends of periods. */
export async function endsRound(seed: number) {
	const { r, book } = await openRound(seed);
	const { dice: d, phones, w } = r;
	r.rots = false;
	const e: Ends = {
		r,
		book,
		owed: new Map(),
		decided: new Map(),
		period: 0,
		clear: null,
		facts: new Map(),
		ends: [],
		unseen: new Map(),
		madeBy: new Map(),
		isOut: new Set(),
		reached: new Map(),
	};
	const result = (wrong: string | null) => ({
		wrong,
		log: r.log,
		reached: e.reached,
	});
	try {
		const kept: { backup: Backup } = { backup: await backUp(r) };
		for (let n = d.below(8); n > 0; n--) {
			await happen(r, kept);
			await Promise.all(r.tasks.splice(0));
		}
		await r.release?.();
		r.release = null;
		for (const phone of phones) {
			phone.faults.nap = undefined;
			phone.faults.changes = undefined;
			phone.faults.writes = async (batch) => {
				if (!r.calm && d.chance(0.1)) throw new Error("offline");
				const said = await w.vault.writes(batch);
				if (r.calm || !d.chance(0.25)) return said;
				note(r, phone, "answer lost");
				throw new Error("the answer is lost");
			};
			await start(phone);
			await noteHeld(e, phone);
		}
		for (let n = 0; n < 3; n++) {
			const by = d.pick(phones);
			const other = phones.find((x) => x !== by) as Phone;
			for (let k = 2 + d.below(5); k > 0; k--)
				await live(e, d.chance(0.7) ? other : by);
			if (d.chance(0.6)) await loseUploads(e, by, other);
			if (!e.clear && !e.isOut.has(by)) await turnOff(e, by);
			for (let k = d.below(4); k > 0; k--) await live(e, other);
			if (e.clear && d.chance(0.8)) await turnOn(e, by);
			for (let k = d.below(6); k > 0; k--)
				await live(e, d.chance(0.8) ? other : by);
		}
		r.calm = true;
		if (e.clear) await turnOn(e, phones[0]);
		for (const phone of [...phones, ...phones]) {
			await sync(e, phone);
			await goOver(e, phone, YES);
			for (let n = 0; n < 2; n++) await sync(e, phone);
		}
		const rows = await (await w.fresh()).rows();
		const all = canonicalJson(rows as never);
		for (const [n, phone] of phones.entries())
			if (canonicalJson((await phone.rows()) as never) !== all)
				return result(`phone ${n} has other rows at the end`);
		for (const phone of phones)
			for (const issue of await phone.issues())
				if (issue.kind === "check_balance") r.asked.add(issue.account.id);
		return result((await legsAstrayOn(await w.fresh(), w)) ?? halfIn(r, rows));
	} catch (error) {
		return result(`threw ${(error as Error).stack}`);
	}
}
