/**
 * Everything at once: two phones that write, undo, move money, keep and
 * discard, on an honest server, while answers are lost, the app dies at any
 * step or sleeps past its lease with a background task taking over, the feed
 * is held back, uploads land between two pages, clocks jump, caches are
 * cleared, rates change and the server is restored. In half of the rounds the
 * disk of the server also damages records, the head among them, and a new phone
 * joins now and then, gives up what nobody here can read, and leaves again.
 * What must hold at the end is in `verdict`, and whenever a phone would vouch
 * for the rows in `vouch`.
 */
import { LEASE_MS } from "../../src/lease";
import { headId, openWire, type WireRecordDto } from "../../src/records";
import type { Action, Issue, ProtectedStore } from "../../src/types";
import { balanceOf, books, spend } from "../ledger";
import { memoryBackend } from "../memory-vault";
import {
	Crash,
	newWorld,
	type Phone,
	p,
	type SealedRow,
	type World,
} from "../world";
import { dice } from "./random";

/** A write the person was told is saved. */
interface Saved {
	key: string;
	/** The row it made. */
	id: string;
	kind: "expense" | "transfer";
	by: Phone;
	undo?: string;
	/** What the person was shown it was priced at. */
	rate?: string;
	/** The actions that took it back, told as saved. */
	undoneBy: string[];
	/** The person put it back after a restore, whatever they did on another phone. */
	kept?: true;
	/** The person let go of it, or no phone and no server had it left. */
	letGo?: true;
	/** The app died before it answered, and nobody asked again. */
	unsure?: true;
}
type Kind = Issue["kind"];
/** Never said of an honest server. */
const ACCUSES: readonly Kind[] = [
	"unreadable",
	"altered",
	"older",
	"forked",
	"missing",
	"withheld",
	"dropped",
	"held",
];
/** What a round came to beyond its checks; each is counted and explained. */
export interface Tally {
	accused: string[];
	refused: string[];
	/** Receipts looked at. */
	vouched: number;
	/** Records still lost at the end, and whether the head is among them. */
	lost: number;
	headless: boolean;
}

type Dice = ReturnType<typeof dice>;
/** Every version of a record that was ever stored, whoever wrote it. */
interface Past {
	/** The versions whose content each version was made from, by record. */
	from: Map<string, Map<number, ReadonlySet<number>>>;
	/** The rows each record has held. */
	rows: Map<string, SealedRow["row"]>;
}
interface Round {
	/** The disk of the server is failing. */
	rots: boolean;
	/** The damage raised a version too, which looks like meddling when there are several. */
	raised: boolean;
	past: Past;
	/** Restores so far, and the one each phone has synced since. */
	restores: number;
	since: Map<Phone, number>;
	w: World;
	dice: Dice;
	phones: readonly [Phone, Phone];
	saved: Map<string, Saved>;
	tally: Tally;
	/** Faults are over. */
	calm: boolean;
	/** A step inside another one: no faults of its own. */
	inside: number;
	release: (() => Promise<void>) | null;
	/** The server was restored, so what an action was about may be gone. */
	restored: boolean;
	/** Phones whose cache was cleared, which only know the mark of the head. */
	cleared: Set<Phone>;
	tasks: Promise<unknown>[];
	/** What happened, to read when a round went wrong. */
	log: string[];
}
const short = (id: string | undefined) => id?.slice(0, 4);
/** Notes what a phone, or the server, did. */
const note = (r: Round, phone: Phone | null, what: string) =>
	void r.log.push(`${phone ? r.phones.indexOf(phone) : "-"} ${what}`);

const wrote = (rows: Record<string, SealedRow>, id: string) =>
	Object.values(rows).filter(({ row }) => row.id === id).length;
const namesRow = (issue: Issue, id: string) =>
	issue.kind === "set_aside" && issue.rows.some((r) => r.rowId === id);

/** The app may die in it; it is started again then. False: it died. */
async function survives(work: () => Promise<unknown>) {
	try {
		await work();
	} catch (error) {
		if (!(error instanceof Crash)) throw error;
		return false;
	}
	return true;
}
const start = async (phone: Phone) => {
	phone.faults.crashIn = undefined;
	await phone.restart();
};

/** The id a write answers with. */
const madeIn = (value: unknown): string | undefined => {
	const { expense, id } = value as { expense?: { id: string }; id?: string };
	return expense?.id ?? id;
};

/** One write, asked again with the same key until it is answered, as the outbox does. */
async function act(r: Round, phone: Phone, through?: ProtectedStore) {
	const { w, dice: d, saved } = r;
	const kind = d.pick([
		"expense",
		"expense",
		"transfer",
		"undo",
		"undo",
		"edit",
	]);
	const amount = String(1 + d.below(40));
	const mine = [...saved.values()].filter(
		(s) => s.by === phone && s.undo && s.undoneBy.length === 0 && !s.unsure,
	);
	const target = kind === "undo" ? d.pick([...mine, undefined]) : undefined;
	let action: Action;
	if (kind === "expense")
		action = w.action("test.priced", spend(w, "x", amount));
	else if (kind === "transfer")
		action = w.action("transfers.create", {
			from: w.id.cash,
			to: w.id.bank,
			amount,
		});
	else if (target) action = w.action("expenses.undo", { token: target.undo });
	else
		action = w.action("expenses.update", {
			id: w.id.lunch,
			title: d.pick(["Lunch", "Dinner", "Brunch"]),
			amount: "12.5",
			currency: "ARS",
			date: "2026-12-23",
		});
	const store = () => through ?? phone.store;
	for (;;) {
		let out: Awaited<ReturnType<ProtectedStore["write"]>> | undefined;
		const lives = await survives(async () => {
			out = await store().write(action);
		});
		if (!lives && r.inside > 0) {
			// It may be kept: nobody was told.
			if (target) target.unsure = true;
			return;
		}
		if (!lives) await start(phone);
		if (!out) continue;
		note(
			r,
			phone,
			`${through ? "task " : ""}${kind} ${short(action.key)} ${target ? `of ${short(target.id)}` : ""} ${out.ok ? `ok ${short(madeIn(out.value))}` : out.error.code}`,
		);
		if (!out.ok) return;
		if (target) target.undoneBy.push(action.key);
		const value = out.value as { undo?: string };
		const id = madeIn(out.value);
		if (kind === "expense" && id)
			saved.set(id, {
				key: action.key,
				id,
				kind,
				by: phone,
				undo: value.undo,
				rate: (await shown(store(), id)) ?? undefined,
				undoneBy: [],
			});
		else if (kind === "transfer" && id)
			saved.set(id, { key: action.key, id, kind, by: phone, undoneBy: [] });
		return;
	}
}
async function shown(store: ProtectedStore, id: string) {
	const out = await store
		.read({ route: ["test", "expense"], input: { id } })
		.catch(() => null);
	return out?.ok ? String((out.value as SealedRow["row"]).exchangeRate) : null;
}

/** The person decides over what is listed. */
async function decide(r: Round, phone: Phone, keeps: number) {
	for (const issue of await phone.issues()) {
		if (issue.kind === "refused") continue;
		if ("discarding" in issue && issue.discarding === "refused") continue;
		const isKept = issue.kind === "set_aside" && r.dice.chance(keeps);
		const lives = await survives(() =>
			isKept ? phone.store.retry(issue.id) : phone.store.discard(issue.id),
		);
		note(
			r,
			phone,
			`${isKept ? "keeps" : "drops"} ${issue.kind} ${short(issue.id)} ${issue.kind === "set_aside" ? issue.rows.map((x) => `${x.change} ${x.table} ${short(x.rowId)}`) : ""}`,
		);
		if (!lives) await start(phone);
		// A discard the app died in may have gone through.
		if (issue.kind !== "set_aside") continue;
		const isGone = !(await phone.issues()).some((i) => i.id === issue.id);
		for (const { rowId, change } of isGone ? issue.rows : []) {
			const one = r.saved.get(rowId);
			// Dropped, or its deletion kept: the person wants it gone.
			if (one && isKept === (change === "removed")) one.letGo = true;
			// Kept, or its deletion dropped: they want it, though they undid it once.
			else if (one && change !== "edited") one.kept = true;
		}
	}
}

/** What was on no phone and not on the server any more when a restore or a cleared cache took the last copy cannot come back. */
async function mourn(r: Round) {
	const onServer = await opened(r.w);
	const rows = [onServer];
	const texts: string[] = [];
	const actions = new Set<string>();
	/** Rows a phone knows were deleted. */
	const deleted = new Set<unknown>();
	for (const phone of r.phones) {
		// Half a pull after a cleared cache is no copy: it may hold half a transfer.
		if (await isWhole(phone)) {
			rows.push(await phone.rows());
			for (const [, text] of await phone.cache().entries("record:")) {
				const { p } = JSON.parse(text);
				if (p?.deleted) deleted.add(p.id);
			}
		}
		for (const [, text] of await phone.actions.entries("aside:"))
			texts.push(text);
		// An action that only names the row, an undo of it, is no copy.
		for (const name of ["action:", "issue:"])
			for (const [, text] of await phone.actions.entries(name)) {
				const { action, sentAt } = JSON.parse(text);
				if (action && !sentAt) actions.add(action.key);
			}
	}
	const isSetAside = (id: string) => texts.some((text) => text.includes(id));
	for (const one of r.saved.values()) {
		const { id, key, undoneBy } = one;
		const isHere = actions.has(key) || rows.some((all) => wrote(all, id) > 0);
		if (!isHere && !isSetAside(id)) one.letGo = true;
		// Nor can the word that it was undone, when a restore brought it back.
		const isKnown =
			wrote(onServer, id) === 0 ||
			deleted.has(id) ||
			undoneBy.some((k) => actions.has(k));
		if (undoneBy.length > 0 && !isKnown && !isSetAside(id)) one.kept = true;
	}
}
const isWhole = async (phone: Phone) =>
	(await phone.cache().entries("feed")).some(
		([, feed]) => JSON.parse(feed).complete,
	);
const opened = async (w: World) => (await w.fresh()).rows();

async function sync(r: Round, phone: Phone) {
	const { dice: d } = r;
	const isArmed = !r.calm && d.chance(0.25);
	if (isArmed) phone.faults.crashIn = d.below(30);
	const lives = await survives(async () => {
		const { status, sent, issues } = await phone.sync();
		const listed = await phone.issues();
		const what = listed.map(
			(i) =>
				`${i.kind} ${short(i.id)}${"discarding" in i ? ` ${i.discarding}` : ""}`,
		);
		note(r, phone, `sync ${status}, ${sent} sent, ${issues} listed ${what}`);
		if (status === "ok") r.since.set(phone, r.restores);
	});
	if (!lives) note(r, phone, "died in a sync");
	// Dead at its very last step, a sync still answers.
	const died = !lives || (isArmed && phone.faults.crashIn === undefined);
	phone.faults.crashIn = undefined;
	if (died || (!r.calm && d.chance(0.2))) await start(phone);
}

async function restore(r: Round, backup: Awaited<ReturnType<World["pulled"]>>) {
	// A restored server has no transaction open.
	await r.release?.();
	r.release = null;
	await r.w.restore(backup);
	r.restored = true;
	r.restores++;
	note(r, null, "restored");
	await mourn(r);
}

/** The faults a phone meets, drawn as it runs. */
function brew(r: Round, phone: Phone) {
	const { w, dice: d } = r;
	const other = () => r.phones.find((x) => x !== phone) as Phone;
	const isFair = () => r.calm || r.inside > 0;
	const within = async (work: () => Promise<unknown>) => {
		r.inside++;
		try {
			await work();
		} finally {
			r.inside--;
		}
	};
	phone.faults.changes = async (q) => {
		if (!isFair() && d.chance(0.05)) throw new Error("offline");
		const page = await w.vault.changes(q);
		// The other phone writes and uploads between two pages.
		if (!isFair() && page.hasMore && d.chance(0.15))
			await within(async () => {
				if (d.chance(0.5)) r.release ??= await w.backend.hold();
				await act(r, other());
				await survives(() => other().sync());
			});
		return page;
	};
	phone.faults.writes = async (batch) => {
		if (!isFair() && d.chance(0.1)) throw new Error("offline");
		const answer = await w.vault.writes(batch);
		if (!isFair() && d.chance(0.25)) {
			note(r, phone, "answer lost");
			throw new Error("the answer is lost");
		}
		return answer;
	};
	// Asleep for longer than the lease, while the background task goes on.
	phone.faults.nap = async () => {
		if (isFair() || !d.chance(0.015)) return;
		await within(async () => {
			w.wait(LEASE_MS * 2);
			note(r, phone, "sleeps");
			const task = await phone.second();
			const work = Promise.all([
				d.chance(0.5) ? act(r, phone, task) : null,
				task.sync(),
			]);
			r.tasks.push(work);
			if (d.chance(0.5)) await work;
			else for (let n = d.below(12); n > 0; n--) await w.backend.settle();
		});
	};
}

async function happen(
	r: Round,
	keepsUpTo: { backup: Awaited<ReturnType<World["pulled"]>> },
) {
	const { w, dice: d } = r;
	const phone = d.pick(r.phones);
	if (r.rots && d.chance(0.12)) return damage(r);
	if (r.rots && d.chance(0.06)) return visit(r);
	const event = d.below(16);
	if (event < 6) {
		if (d.chance(0.15)) phone.faults.crashIn = d.below(6);
		await act(r, phone);
		if (phone.faults.crashIn !== undefined) phone.faults.crashIn = undefined;
	} else if (event < 11) await sync(r, phone);
	else if (event === 11) r.release ??= await w.backend.hold();
	else if (event === 12) {
		await r.release?.();
		r.release = null;
	} else if (event === 13) {
		const what = d.pick(["rate", "rate", "clear", "clock"]);
		if (what === "rate") w.rate(String(1000 + d.below(500)));
		else if (what === "clock")
			w.wait(d.pick([-3_600_000, 3_600_000, 86_400_000, -86_400_000]));
		else {
			await phone.wipeCache();
			note(r, phone, "cache cleared");
			r.cleared.add(phone);
			await mourn(r);
		}
	} else if (event === 14) {
		const isBackup = d.chance(0.5);
		// While the feed is held back it does not give the whole vault.
		if (isBackup && !r.release) keepsUpTo.backup = await w.pulled();
		if (!isBackup && d.chance(0.5)) await restore(r, keepsUpTo.backup);
	} else await decide(r, phone, 0.7);
}

/** Notes what an upload wrote, as the server stores it. */
function remember(r: Pick<Round, "w" | "past" | "log">, writes: Writes) {
	const { from, rows } = r.past;
	const wrote: string[] = [];
	for (const { id, baseVersion, ciphertext } of writes) {
		const version = baseVersion + 1;
		const wire = { id, version, ciphertext } as WireRecordDto;
		const opened = openWire(p, r.w.keys, wire);
		if (!("payload" in opened)) throw new Error("A phone wrote nonsense");
		const { mended, row } = opened.payload;
		const { from: copy, at } = (mended ?? {}) as { from: number; at: number };
		const base = at === version ? copy : baseVersion;
		const made = from.get(id) ?? new Map<number, ReadonlySet<number>>();
		from.set(id, made.set(version, new Set([base, ...(made.get(base) ?? [])])));
		if (row) rows.set(id, row as SealedRow["row"]);
		const { table = "head", id: gone } = opened.payload;
		const kept = row as SealedRow["row"] | undefined;
		const name = `${table} ${short(String(kept?.id ?? gone ?? ""))}`;
		wrote.push(
			`${short(id)} v${version}${at === version ? ` from ${copy}` : ""} ${row || table === "head" ? "" : "gone "}${name}`,
		);
	}
	r.log.push(`  stored ${wrote.join(", ")}`);
}
type Writes = Parameters<World["vault"]["writes"]>[0]["writes"];

/** The disk of the server damages a record. */
async function damage(r: Round) {
	const { w, dice: d } = r;
	const all = await w.pulled();
	const head = headId(p, w.keys);
	const id = d.chance(0.15) ? head : d.pick(all).id;
	const isRaised = d.chance(0.2);
	r.raised ||= isRaised;
	const how = {
		...(d.chance(0.25) && { key: true as const }),
		...(isRaised && { raised: true as const }),
		// Most broken disks tell nobody: only a pull of the whole vault sees it.
		...((d.chance(0.5) || r.release) && { silent: true as const }),
	};
	await w.backend.damage(id, how);
	note(r, null, `damaged ${short(id)} ${Object.keys(how)}`);
}

/** A new phone joins, shows what it can, may give up what it cannot read, and is gone again. */
async function visit(r: Round, isLast = false) {
	const { w, dice: d } = r;
	const guest = w.phone();
	await guest.restart();
	const { status } = await guest.sync();
	note(r, null, `a visit: ${status}`);
	const isPartial = await guest.store.isPartial();
	const all = (await w.pulled()).filter(
		(wire) => "payload" in openWire(p, w.keys, wire),
	);
	const isHeadGood = all.some((wire) => wire.id === headId(p, w.keys));
	if (
		isPartial &&
		(isHeadGood || !(await balanceOf(guest, w.id.cash).catch(() => "gone")))
	)
		throw new Error("A new phone does not show what it opened");
	if (!r.release && !isHeadGood && !isPartial)
		throw new Error("A new phone does not say that rows may be missing");
	if (isLast || d.chance(0.7)) {
		for (const issue of await guest.issues())
			if ("discarding" in issue && issue.discarding !== "refused") {
				note(r, null, `the visitor ${issue.discarding} ${short(issue.id)}`);
				await guest.store.discard(issue.id);
			}
		await guest.sync();
	}
	await vouch(r, guest);
}

/** The records a phone holds as good, with their versions. */
async function copies(phone: Phone): Promise<[id: string, version: number][]> {
	return (await phone.cache().entries("record:")).flatMap(([key, text]) => {
		const { v, p: payload } = JSON.parse(text);
		return payload && !payload.givenUp
			? [[key.slice(7), v] as [string, number]]
			: [];
	});
}

/** A receipt a phone would leave now lets no other phone drop anything these rows do not have. */
async function vouch(r: Round, phone: Phone) {
	const { w, past } = r;
	const receipt = await phone.store.period.receiptFor();
	const head = headId(p, w.keys);
	// The server takes it only for the head it has.
	const theirs = (await w.pulled()).find((x) => x.id === head);
	if (!receipt || r.release || theirs?.version !== receipt.head) return;
	// A host syncs first, so it knows of a restore.
	const isGuest = !r.phones.includes(phone);
	if (!isGuest && (r.since.get(phone) ?? 0) !== r.restores) return;
	// What this phone would hand back.
	const now = new Map(await copies(phone));
	r.tally.vouched++;
	for (const other of r.phones) {
		// One that never saw the restored vault holds another past.
		if (other === phone || (r.since.get(other) ?? 0) !== r.restores) continue;
		if (!(await isWhole(other))) continue;
		if (!(await other.store.period.fits([receipt]))) continue;
		for (const [id, version] of await copies(other)) {
			const at = now.get(id) ?? 0;
			if (id === head || at === version) continue;
			if (!past.from.get(id)?.get(at)?.has(version))
				throw new Error(
					`A receipt at ${receipt.head} lets go of ${short(id)}, version ${version} under ${at}`,
				);
		}
	}
}

/** Notes what is said of the server, and by whom. */
async function listen(r: Round) {
	for (const phone of r.phones)
		for (const { kind } of await phone.issues()) {
			// Without its rows a phone only knows that the server is older than its mark.
			if (kind === "older" && r.cleared.has(phone)) continue;
			// Said of a damaged record, and of several whose versions moved.
			const isDamage = kind === "altered" || kind === "unreadable";
			if (r.rots && isDamage) continue;
			if (r.raised && kind === "withheld") continue;
			if (ACCUSES.includes(kind)) r.tally.accused.push(kind);
		}
}

/** What is wrong at the end, or null. */
async function verdict(r: Round): Promise<string | null> {
	const { w, phones } = r;
	const fresh = await w.fresh();
	if (r.rots && (await fresh.store.isPartial())) return headless(r);
	const rows = await fresh.rows();
	const lost = new Set(await fresh.store.period.owed());
	r.tally.lost = lost.size;
	for (const [n, phone] of phones.entries()) {
		const { status } = await phone.sync();
		if (status !== "ok") return `phone ${n} ends ${status}`;
		if (JSON.stringify(await phone.rows()) !== JSON.stringify(rows))
			return `phone ${n} has other rows`;
		// The account itself may be what was lost.
		const cash = (one: Phone) =>
			balanceOf(one, w.id.cash).catch(() => (lost.size > 0 ? "lost" : "gone"));
		if ((await cash(phone)) !== (await cash(fresh)))
			return `phone ${n} shows another balance`;
	}
	const about = new Set(
		[...lost].flatMap((id) => {
			const { id: own, expenseId, transferId } = r.past.rows.get(id) ?? {};
			return [own, expenseId, transferId].filter(Boolean);
		}),
	);
	// Without a leg that is lost the books of its account cannot be right.
	for (const [stored, byLegs] of Object.values(await books(fresh)))
		if (stored !== byLegs && lost.size === 0)
			return `a balance is ${stored}, its legs say ${byLegs}`;
	const issues = (await Promise.all(phones.map((x) => x.issues()))).flat();
	const refused = new Set(
		issues.flatMap((i) => (i.kind === "refused" ? [i.id] : [])),
	);
	for (const issue of issues)
		if (issue.kind === "refused")
			r.tally.refused.push(
				`${issue.action.route.join(".")} ${issue.error.code}${r.restored ? " after a restore" : ""}`,
			);
	for (const one of r.saved.values()) {
		if (about.has(one.id)) continue;
		const said = wrongWith(one, rows, issues, refused);
		if (said) return `${one.kind} ${one.id}: ${said}`;
	}
	return null;
}

/** Nobody can read the head any more: each phone still shows what it has, and none vouches for it. */
async function headless(r: Round): Promise<string | null> {
	r.tally.headless = true;
	for (const [n, phone] of r.phones.entries()) {
		await phone.sync();
		if (await phone.store.period.receiptFor())
			return `phone ${n} vouches for a vault without a head`;
		if (!(await balanceOf(phone, r.w.id.cash)))
			return `phone ${n} shows nothing`;
	}
	return null;
}

function wrongWith(
	one: Saved,
	rows: Record<string, SealedRow>,
	issues: readonly Issue[],
	refused: ReadonlySet<string>,
): string | null {
	const { id, key, kind, rate } = one;
	const there = wrote(rows, id);
	const legs = Object.values(rows).filter(
		({ table, row }) =>
			table === "AccountLeg" && (row.expenseId === id || row.transferId === id),
	).length;
	if (there > 1) return "stored twice";
	if (legs !== there * (kind === "transfer" ? 2 : 1))
		return `stored ${there} times with ${legs} legs`;
	const row = Object.values(rows).find((r) => r.row.id === id)?.row;
	if (row && rate && row.exchangeRate !== rate)
		return `shown at ${rate}, stored at ${row.exchangeRate}`;
	if (there && refused.has(key)) return "stored, and listed as refused";
	const isListed = refused.has(key) || issues.some((i) => namesRow(i, id));
	if (one.letGo || one.unsure) return null;
	const isUndone = one.undoneBy.some((undo) => !refused.has(undo));
	if (isUndone)
		return there && !isListed && !one.kept ? "undone, and back" : null;
	return there || isListed ? null : "gone without a word";
}

export async function stormRound(
	seed: number,
): Promise<Tally & { wrong: string | null; log: string[] }> {
	const d = dice(seed);
	const backend = await memoryBackend();
	backend.pageSize = d.pick([2, 4, 9, 50]);
	const { writes } = backend.vault;
	// The server stores a batch in the order of its ids, so the head comes anywhere.
	backend.vault.writes = (batch) =>
		writes({
			writes: [...batch.writes].sort((a, b) => (a.id < b.id ? -1 : 1)),
		});
	// Keys and ids are drawn too: they decide the order of the feed.
	const w = await newWorld(backend, (n) =>
		Uint8Array.from({ length: n }, () => d.below(256)),
	);
	const log: string[] = [];
	const past: Past = { from: new Map(), rows: new Map() };
	const store = backend.vault.writes;
	backend.vault.writes = async (batch) => {
		const answer = await store(batch);
		remember({ w, past, log }, batch.writes);
		return answer;
	};
	const phones = await w.phones(2);
	const r: Round = {
		w,
		dice: d,
		phones,
		saved: new Map(),
		tally: { accused: [], refused: [], vouched: 0, lost: 0, headless: false },
		rots: d.chance(0.5),
		raised: false,
		past,
		restores: 0,
		since: new Map(),
		calm: false,
		inside: 0,
		release: null,
		restored: false,
		cleared: new Set(),
		tasks: [],
		log,
	};
	for (const phone of phones) brew(r, phone);
	try {
		const kept = { backup: await w.pulled() };
		for (let n = 0; n < 30; n++) {
			await happen(r, kept);
			note(r, null, `${n}${r.release ? " held" : ""}`);
			await Promise.all(r.tasks.splice(0));
			await listen(r);
			for (const phone of phones) await vouch(r, phone);
		}
		r.calm = true;
		await r.release?.();
		await Promise.all(r.tasks.splice(0));
		for (const phone of phones) await start(phone);
		for (let n = 0; n < 3; n++)
			for (const phone of phones) {
				await sync(r, phone);
				await listen(r);
				await decide(r, phone, 0.7);
				await sync(r, phone);
			}
		// Damage nobody was told of comes to light with a phone that pulls it all.
		for (let n = 0; r.rots && n < 2; n++) {
			await visit(r, true);
			for (const phone of [...phones, ...phones]) {
				await sync(r, phone);
				await decide(r, phone, 0.7);
			}
		}
		for (const phone of [...phones, ...phones]) await sync(r, phone);
		await listen(r);
		for (const phone of phones) await vouch(r, phone);
		return { ...r.tally, wrong: await verdict(r), log: r.log };
	} catch (error) {
		return {
			...r.tally,
			wrong: `threw ${(error as Error).stack}`,
			log: r.log,
		};
	}
}
