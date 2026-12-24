/**
 * Everything at once: two phones that write, undo, move money, keep and
 * discard, on an honest server, while answers are lost, the app dies at any
 * step or sleeps past its lease with a background task taking over, the feed
 * is held back, uploads land between two pages, clocks jump, caches are
 * cleared, rates change and the server is restored. What must hold at the end
 * is in `verdict`.
 */
import { LEASE_MS } from "../../src/lease";
import type { Action, Issue, ProtectedStore } from "../../src/types";
import { balanceOf, books, spend } from "../ledger";
import { memoryBackend } from "../memory-vault";
import {
	Crash,
	newWorld,
	type Phone,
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
}

type Dice = ReturnType<typeof dice>;
interface Round {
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
	const isArmed = d.chance(0.25);
	if (isArmed) phone.faults.crashIn = d.below(30);
	const lives = await survives(async () => {
		const { status, sent, issues } = await phone.sync();
		note(r, phone, `sync ${status}, ${sent} sent, ${issues} listed`);
	});
	if (!lives) note(r, phone, "died in a sync");
	// Dead at its very last step, a sync still answers.
	const died = !lives || (isArmed && phone.faults.crashIn === undefined);
	phone.faults.crashIn = undefined;
	if (died || d.chance(0.2)) await start(phone);
}

async function restore(r: Round, backup: Awaited<ReturnType<World["pulled"]>>) {
	// A restored server has no transaction open.
	await r.release?.();
	r.release = null;
	await r.w.restore(backup);
	r.restored = true;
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

/** Notes what is said of the server, and by whom. */
async function listen(r: Round) {
	for (const phone of r.phones)
		for (const { kind } of await phone.issues()) {
			// Without its rows a phone only knows that the server is older than its mark.
			if (kind === "older" && r.cleared.has(phone)) continue;
			if (ACCUSES.includes(kind)) r.tally.accused.push(kind);
		}
}

/** What is wrong at the end, or null. */
async function verdict(r: Round): Promise<string | null> {
	const { w, phones } = r;
	const fresh = await w.fresh();
	const rows = await fresh.rows();
	for (const [n, phone] of phones.entries()) {
		const { status } = await phone.sync();
		if (status !== "ok") return `phone ${n} ends ${status}`;
		if (JSON.stringify(await phone.rows()) !== JSON.stringify(rows))
			return `phone ${n} has other rows`;
		if (
			(await balanceOf(phone, w.id.cash)) !==
			(await balanceOf(fresh, w.id.cash))
		)
			return `phone ${n} shows another balance`;
	}
	for (const [stored, byLegs] of Object.values(await books(fresh)))
		if (stored !== byLegs)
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
		const said = wrongWith(one, rows, issues, refused);
		if (said) return `${one.kind} ${one.id}: ${said}`;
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
	const phones = await w.phones(2);
	const r: Round = {
		w,
		dice: d,
		phones,
		saved: new Map(),
		tally: { accused: [], refused: [] },
		calm: false,
		inside: 0,
		release: null,
		restored: false,
		cleared: new Set(),
		tasks: [],
		log: [],
	};
	for (const phone of phones) brew(r, phone);
	try {
		const kept = { backup: await w.pulled() };
		for (let n = 0; n < 30; n++) {
			await happen(r, kept);
			note(r, null, `${n}${r.release ? " held" : ""}`);
			await Promise.all(r.tasks.splice(0));
			await listen(r);
		}
		r.calm = true;
		await r.release?.();
		await Promise.all(r.tasks.splice(0));
		for (const phone of phones) await start(phone);
		for (let n = 0; n < 3; n++)
			for (const phone of phones) {
				await phone.sync();
				await listen(r);
				await decide(r, phone, 0.7);
				await phone.sync();
			}
		for (const phone of [...phones, ...phones]) await phone.sync();
		await listen(r);
		return { ...r.tally, wrong: await verdict(r), log: r.log };
	} catch (error) {
		return {
			...r.tally,
			wrong: `threw ${(error as Error).stack}`,
			log: r.log,
		};
	}
}
