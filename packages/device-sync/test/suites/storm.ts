/**
 * Everything at once: two phones that write, undo, move money, keep and
 * discard, on an honest server, while answers are lost, the app dies at any
 * step or sleeps past its lease with a background task taking over, the feed
 * is held back, uploads land between two pages, clocks jump, caches are
 * cleared, rates change and the server is restored. In half of the rounds the
 * disk of the server also damages records, the head among them, and a new phone
 * joins now and then, gives up what nobody here can read, and leaves again.
 * What must hold at the end is in `verdict`, and whenever a phone would vouch
 * for the rows in `vouch`. Accounts and categories are made, used and deleted
 * on the way, and deleted categories brought back. What the undo of a Keep is
 * held to is in storm-undo.ts.
 */
import { createHash } from "node:crypto";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { canonicalJson } from "@retrospend/crypto";
import { confirmedIn } from "../../src";
import { keepKeyOf } from "../../src/action-log";
import type { Aside } from "../../src/aside";
import { LEASE_MS } from "../../src/lease";
import { DiscardRefused } from "../../src/mend";
import {
	headId,
	openWire,
	recordId,
	sealOf,
	type WireRecordDto,
} from "../../src/records";
import type {
	Action,
	Issue,
	ProtectedStore,
	SetAsideRow,
} from "../../src/types";
import { wholeRow } from "../fake-db";
import { balanceOf, spend } from "../ledger";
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
import {
	createBalances,
	createLineage,
	createUnits,
	createWatch,
	type Lineage,
	legsAstrayOn,
} from "./storm-model";
import { createSeen } from "./storm-seen";
import {
	changedIn,
	chosenIn,
	type KeptChoice,
	readBy,
	reasonAgainst,
	reasonAgainstKeep,
	wrongUndo,
} from "./storm-undo";

interface Edited {
	key: string;
	title: string;
	amount: string;
	at: string;
	by: Phone;
	/** On no phone and not on the server any more: a restore or a cleared cache took the last copy. */
	gone?: true;
}
/** A write the person was told is saved. */
export interface Saved {
	key: string;
	/** The row it made. */
	id: string;
	kind: "expense" | "transfer" | "move";
	by: Phone;
	undo?: string;
	amount: string;
	/** The accounts its entries are in. */
	accounts: string[];
	/** What it was filed under when it was made. */
	categoryId?: string;
	/** It was put back while one of them was gone. */
	isCut?: boolean;
	/** What the person was shown it was priced at. */
	rate?: string;
	/** The actions that took it back, told as saved; each with the undo of that, once somebody made it. */
	undoneBy: { key: string; by: Phone; undo?: string; back?: string }[];
	/** What it was edited to, told as saved. */
	edits: Edited[];
	touched: Set<Phone>;
	/** The person put it back after a restore, whatever they did on another phone. */
	kept?: true;
	/** The person let go of it, or no phone and no server had it left. */
	letGo?: true;
	/** The person chose between two versions of it. */
	judged?: true;
	/** Told as refused when it was sent, as a restore took what it needs. When that is back it goes in, at the price of that day. */
	wasRefused?: true;
	/** The app died before it answered, and nobody asked again. */
	unsure?: true;
	/** Deleted and put back, and then a restore: either is right. */
	loose?: true;
	/** Its lost deletion was kept, told as done: the action that did, while nobody wanted the row back since. */
	goneBy?: { by: Phone; key: string };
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
	/** Known limits a round ran into (docs/security/threat-model.md, types.ts). */
	limits: string[];
	/** Records still lost at the end, and whether the head is among them. */
	lost: number;
	headless: boolean;
	/** A print of every byte that was uploaded, in its order. */
	print: string;
}

type Dice = ReturnType<typeof dice>;
/** Every version of a record that was ever stored, whoever wrote it. */
interface Past {
	/** The versions whose content each version was made from, by record. */
	from: Map<string, Map<number, ReadonlySet<number>>>;
	/** The rows each record has held. */
	rows: Map<string, SealedRow["row"]>;
}
interface Kept extends KeptChoice {
	/** The name of the choice. */
	id: string;
	by: Phone;
	rows: SetAsideRow[];
	undo: string;
	/** Nobody else wrote while it was kept, so `before` is what an undo at once leaves. */
	isAlone: boolean;
	/** The restores there were before it. */
	restores: number;
	/** The writes the server had taken before it. */
	writes: number;
	/** It was taken back, or may have been: the app died in that. */
	isOver?: true;
}
/** A category made in this round. */
interface Filed {
	id: string;
	isDeleted?: true;
	/** Who deleted it last, with the undo of that. */
	goneBy?: { by: Phone; undo: string };
}
export interface Round {
	/** Balances that were typed, with the undo of each. */
	typings: { by: Phone; account: string; undo: string }[];
	/** Choices that were kept, with the undo of each. */
	keeps: Kept[];
	/** Balances are typed in this round, or transfers move units the budget counts: a typed balance caps them. */
	types: boolean;
	counts: boolean;
	/** A clock went back, so the newest edit is not the last one. */
	turnedBack: boolean;
	moves: number;
	/** The accounts opened in this round. One that somebody deletes may take entries along, on any phone and after any restore. */
	opened: { id: string; isDeleted?: true }[];
	categories: Filed[];
	/** Envelope groups made in this round, and the envelopes in them. */
	groups: string[];
	envelopes: string[];
	/** The accounts that asked for their balance at some time: their legs need not explain it any more. */
	asked: Set<string>;
	/** What the next edit, deletion or undo of one is about, when that is not left to chance. */
	about?: Saved;
	/** Every record that was damaged. */
	hurt: Set<string>;
	/** A budget movement was damaged. */
	blind: boolean;
	/** Moves the person was told are refused, or was told nothing of. */
	never: Set<string>;
	/** The disk of the server is failing. */
	rots: boolean;
	/** The damage took a nonce, or a version as well: that can't be told from a record that is held back. */
	raised: boolean;
	past: Past;
	lineage: Lineage;
	/** What each phone held, and what is owed for it. */
	watch: ReturnType<typeof createWatch>;
	/** Which content was made by somebody who saw which. */
	seen: ReturnType<typeof createSeen>;
	balances: ReturnType<typeof createBalances>;
	units: ReturnType<typeof createUnits>;
	/** Restores so far, and the one each phone has synced since. */
	restores: number;
	since: Map<Phone, number>;
	w: World;
	dice: Dice;
	/** For what came later: the rest of a round stays what its number says. */
	more: Dice;
	/** Only issues of this kind are decided on. */
	only?: Issue["kind"];
	phones: readonly [Phone, Phone];
	saved: Map<string, Saved>;
	tally: Tally;
	/** Faults are over. */
	calm: boolean;
	/** How often an app slept, with a task beside it. */
	naps: number;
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
export const short = (id: string | undefined) => id?.slice(0, 4);
/** Notes what a phone, or the server, did. */
export const note = (r: Round, phone: Phone | null, what: string) =>
	void r.log.push(`${phone ? r.phones.indexOf(phone) : "-"} ${what}`);

const wrote = (rows: Record<string, SealedRow>, id: string) =>
	Object.values(rows).filter(({ row }) => row.id === id).length;
const namesRow = (issue: Issue, id: string) =>
	issue.kind === "set_aside" && issue.rows.some((r) => r.rowId === id);

/** The app may die in it; it is started again then. False: it died. */
export async function survives(work: () => Promise<unknown>) {
	try {
		await work();
	} catch (error) {
		if (!(error instanceof Crash)) throw error;
		return false;
	}
	return true;
}
/** Once at a time: a task of the other phone that is still at it may start this one as well. */
const starting = new WeakMap<Phone, Promise<void>>();
export const start = (phone: Phone): Promise<void> => {
	phone.faults.crashIn = undefined;
	const begun =
		starting.get(phone) ??
		phone.restart().finally(() => void starting.delete(phone));
	starting.set(phone, begun);
	return begun;
};

/** The id a write answers with. */
const madeIn = (value: unknown): string | undefined => {
	const { expense, id } = value as { expense?: { id: string }; id?: string };
	return expense?.id ?? id;
};

/** What a write is about, and what the model takes from its answer. */
interface Draft {
	what: string;
	action: Action;
	target?: Saved;
	/** Of an action on two rows, the other one. */
	other?: Saved;
	told(
		value: { undo?: string; deleted?: string[] },
		id: string,
		/** Where it was made: the app itself may be asleep in the middle of a step. */
		store: ProtectedStore,
	): void | Promise<void>;
}
/** A new row the person was told of. */
const saves =
	(
		r: Round,
		by: Phone,
		kind: Saved["kind"],
		key: string,
		amount: string,
		accounts: string[] = [],
		categoryId?: string,
	) =>
	(value: { undo?: string }, id: string) => {
		const { undo } = value;
		const touched = new Set([by]);
		const more = { undoneBy: [], edits: [], touched };
		const about = { key, id, kind, by, amount, accounts, categoryId };
		const one: Saved = { ...about, ...more };
		r.saved.set(id, undo ? { ...one, undo } : one);
	};

/** Cash and the bank, and those opened in this round that nobody deleted. */
const accountsOf = ({ w, opened }: Round) => [
	w.id.cash,
	w.id.bank,
	...opened.flatMap(({ id, isDeleted }) => (isDeleted ? [] : [id])),
];

/** A category of this round that nobody deleted, as often as not. */
const categoryOf = ({ dice: d, categories }: Round) =>
	d.chance(0.5)
		? d.pick(categories.filter(({ isDeleted }) => !isDeleted))?.id
		: undefined;

/** A write about an envelope of this round. */
function onEnvelope(
	{ w, dice: d, envelopes }: Round,
	what: string,
	more: object = {},
): Draft | null {
	const id = d.pick(envelopes);
	if (!id) return null;
	const action = w.action(`budget.${what}`, { id, ...more });
	return { what: `${what} of ${short(id)}`, action, told: () => {} };
}

const DRAFTS: Record<
	string,
	(r: Round, phone: Phone) => Draft | null | Promise<Draft | null>
> = {
	expense(r, phone) {
		const amount = String(1 + r.dice.below(40));
		const [, , ...opened] = accountsOf(r);
		const isThere = opened.length > 0 && r.dice.chance(0.5);
		const accountId = isThere ? r.dice.pick(opened) : r.w.id.cash;
		const categoryId = categoryOf(r);
		const input = { ...spend(r.w, "x", amount), accountId, categoryId };
		const action = r.w.action("test.priced", input);
		return {
			what: `expense from ${short(accountId)}${categoryId ? ` in ${short(categoryId)}` : ""}`,
			action,
			told: saves(
				r,
				phone,
				"expense",
				action.key,
				amount,
				[accountId],
				categoryId,
			),
		};
	},
	transfer(r, phone) {
		const { w, dice: d } = r;
		const amount = String(5 + d.below(40));
		const units = r.counts ? { counted: String(1 + d.below(5)) } : {};
		const [, , ...opened] = accountsOf(r);
		const pair = d.chance(0.6)
			? [w.id.cash, w.id.bank]
			: [w.id.bank, w.id.cash];
		// Into one that was opened as often as not, and now and then out of it.
		const isThere = opened.length > 0 && d.chance(0.6);
		if (isThere) pair[d.chance(0.75) ? 1 : 0] = d.pick(opened);
		const [from, to] = pair as [string, string];
		// Only what cash counts already is there to be moved.
		const counted = from === w.id.cash ? units : {};
		const input = { from, to, amount, ...counted };
		const action = w.action("transfers.create", input);
		return {
			what: `transfer ${short(from)} to ${short(to)}`,
			action,
			told: saves(r, phone, "transfer", action.key, amount, [from, to]),
		};
	},
	/** Money between two envelopes; one that is refused must never be stored. */
	move(r, phone) {
		const { w, dice: d } = r;
		const amount = String(1 + d.below(70));
		const [fromEnvelopeId, toEnvelopeId] = d.chance(0.6)
			? [w.id.food, w.id.fun]
			: [w.id.fun, w.id.food];
		const id = `move-${r.moves++}`;
		const input = { id, fromEnvelopeId, toEnvelopeId, amount };
		const action = w.action("budget.move", input);
		r.never.add(id);
		return {
			what: "move",
			action,
			told: (value) => {
				r.never.delete(id);
				saves(r, phone, "move", action.key, amount)(value, id);
			},
		};
	},
	/** An account, empty or nearly, so that what is spent from it takes units along. */
	open({ w, dice: d, opened }) {
		if (opened.length > 2) return null;
		const input = { name: `a${opened.length}`, balance: d.pick(["0", "15"]) };
		return {
			what: "open an account",
			action: w.action("accounts.create", input),
			told: (_, id) => void opened.push({ id }),
		};
	},
	/** Deletes one with all that is in it. */
	shut({ w, dice: d, opened }) {
		const one = d.pick(opened.filter((x) => !x.isDeleted));
		if (!one) return null;
		// Also when nobody hears whether it was.
		one.isDeleted = true;
		return {
			what: `delete the account ${short(one.id)}`,
			action: w.action("accounts.delete", { id: one.id }),
			told: () => {},
		};
	},
	/** A group of envelopes, and what a person does to one: each a write of its own, so each row is lost by itself. */
	group({ w, dice: d, groups }) {
		if (groups.length > 1) return null;
		return {
			what: "make a group",
			action: w.action("budget.group", { name: `g${d.below(99)}` }),
			told: (_, id) => void groups.push(id),
		};
	},
	envelope({ w, dice: d, groups, envelopes }) {
		const groupId = d.pick(groups);
		if (!groupId || envelopes.length > 3) return null;
		const input = { groupId, name: `e${envelopes.length}` };
		return {
			what: `make an envelope in ${short(groupId)}`,
			action: w.action("budget.envelope", input),
			told: (_, id) => void envelopes.push(id),
		};
	},
	main: (r) => onEnvelope(r, "main"),
	limit: (r) => onEnvelope(r, "limit", { amount: `${1 + r.dice.below(20)}` }),
	name: (r) => onEnvelope(r, "name", { name: `n${r.moves++}` }),
	/** A category to file under. */
	file({ w, categories }) {
		if (categories.length > 2) return null;
		const input = { name: `c${categories.length}` };
		return {
			what: "make a category",
			action: w.action("categories.create", input),
			told: (_, id) => void categories.push({ id }),
		};
	},
	/** Deletes one: what is filed under it stays, with none. */
	unfile({ w, dice: d, categories, saved }, phone) {
		const one = d.pick(categories.filter((x) => !x.isDeleted));
		if (!one) return null;
		one.isDeleted = true;
		// That changes what is filed under it.
		for (const x of saved.values())
			if (x.categoryId === one.id) x.touched.add(phone);
		return {
			what: `delete the category ${short(one.id)}`,
			action: w.action("categories.delete", { params: { id: one.id } }),
			told: ({ undo }) => {
				if (undo) one.goneBy = { by: phone, undo };
			},
		};
	},
	/** Takes that back, with what was filed under it. */
	refile({ w, dice: d, categories, watch }, phone) {
		const one = d.pick(categories.filter((x) => x.goneBy?.by === phone));
		if (!one?.goneBy) return null;
		const token = one.goneBy.undo;
		return {
			what: `undo of deleting the category ${short(one.id)}`,
			action: w.action("categories.undo", { token }),
			told: () => {
				delete one.goneBy;
				delete one.isDeleted;
				watch.wantsBack(one.id);
			},
		};
	},
	/** The person types what an account holds. */
	typed(r, phone) {
		const { w, dice: d, types, balances, typings } = r;
		if (!types) return null;
		const input = {
			id: d.pick(accountsOf(r)),
			balance: String(500 + d.below(1000)),
		};
		const action = w.action("accounts.updateBalance", input);
		balances.typed(phone, input.id);
		return {
			what: "typed",
			action,
			told: ({ undo }) =>
				void (undo && typings.push({ by: phone, account: input.id, undo })),
		};
	},
	/** Takes a typed balance back. */
	untyped({ w, dice: d, typings, balances }, phone) {
		const mine = typings.filter(({ by }) => by === phone);
		if (mine.length === 0) return null;
		const { undo, account } = d.pick(mine);
		const action = w.action("accounts.undoBalance", { token: undo });
		return {
			what: "undo of a balance",
			action,
			told: () => balances.untyped(phone, account),
		};
	},
	/** What changes an account and says nothing of its balance. */
	account(r) {
		const { w, dice: d } = r;
		const id = d.pick(accountsOf(r));
		const [what, more] = d.pick([
			["update", { name: `a${r.moves++}` }],
			["close", {}],
			["reopen", {}],
		] as const);
		const action = w.action(`accounts.${what}`, { id, ...more });
		return { what: `account ${what}`, action, told: () => {} };
	},
	async edit(r, phone) {
		const { w, dice: d } = r;
		const one = r.about ?? d.pick([...r.saved.values()].filter(isLive));
		const n = r.moves++;
		// The category as the person sees it, which they leave as it is.
		const rows = Object.values(await phone.rows());
		const is = rows.find(({ row }) => row.id === one?.id)?.row;
		const categoryId = is?.categoryId ?? undefined;
		// Each its own, so what is there says which edit it is from.
		const [title, amount] = [`t${n}`, `${1 + d.below(40)}.${n + 100}`];
		const action = w.action("expenses.update", {
			id: one?.id ?? w.id.lunch,
			title,
			amount,
			currency: "ARS",
			date: one ? "2026-12-24" : "2026-12-23",
			categoryId,
		});
		const { key, at } = action;
		one?.touched.add(phone);
		return {
			what: "edit",
			action,
			target: one,
			told: () => {
				one?.edits.push({ key, title, amount, at, by: phone });
				delete one?.goneBy;
			},
		};
	},
	delete(r, phone) {
		const one = r.about ?? r.dice.pick([...r.saved.values()].filter(isLive));
		if (!one) return null;
		const action = r.w.action("expenses.delete", { params: { id: one.id } });
		one.touched.add(phone);
		return {
			what: "delete",
			action,
			target: one,
			told: ({ undo }) =>
				void one.undoneBy.push({ key: action.key, by: phone, undo }),
		};
	},
	/** Two at once: one that cannot be read must not be passed over. */
	async bulk(r, phone) {
		const live = [...r.saved.values()].filter(isLive);
		const [one, other] = [r.dice.pick(live), r.dice.pick(live)];
		if (!one || !other || one === other) return null;
		// Only what is on the person's screen can be picked.
		const rows = await phone.rows();
		if (!wrote(rows, one.id) || !wrote(rows, other.id)) return null;
		const ids = [one.id, other.id];
		const action = r.w.action("expenses.bulkDelete", { ids });
		for (const x of [one, other]) x.touched.add(phone);
		return {
			what: "bulk delete",
			action,
			target: one,
			other,
			told: ({ deleted }) => {
				for (const x of [one, other])
					if (deleted?.includes(x.id))
						x.undoneBy.push({ key: action.key, by: phone });
			},
		};
	},
	/** Takes back what this phone made or deleted. */
	undo(r, phone) {
		const { w, dice: d } = r;
		const all = [...r.saved.values()].filter((s) => !s.unsure);
		const made = all.filter(
			(s) => s.by === phone && s.undo && s.undoneBy.length === 0,
		);
		const deleted = all.flatMap((s) =>
			(r.about && s !== r.about ? [] : s.undoneBy)
				.filter((u) => u.by === phone && u.undo && !u.back)
				.map((u) => ({ one: s, by: u })),
		);
		if ((r.about || d.chance(0.5)) && deleted.length > 0) {
			const { one, by } = d.pick(deleted);
			const action = w.action("expenses.undo", { token: by.undo });
			return {
				what: "undo of a delete",
				action,
				target: one,
				told: async (_, __, store) => {
					by.back = action.key;
					// Without the leg, when a restore took the account by then.
					const shown = await ledgerOn({ store });
					one.isCut ||= one.accounts.some(
						(id) => !shown.some(({ row }) => row.id === id),
					);
					delete one.goneBy;
					r.watch.wantsBack(one.id);
				},
			};
		}
		const one = d.pick(made);
		if (!one) return null;
		const action = w.action("expenses.undo", { token: one.undo });
		return {
			what: "undo",
			action,
			target: one,
			told: () => void one.undoneBy.push({ key: action.key, by: phone }),
		};
	},
};
const isLive = (s: Saved) =>
	s.kind === "expense" && !s.unsure && s.undoneBy.length === 0;
const KINDS = [
	"expense",
	"transfer",
	"move",
	"typed",
	"edit",
	"edit",
	"delete",
	"bulk",
	"undo",
	"untyped",
	"account",
	"open",
	"open",
	"shut",
	"file",
	"file",
	"unfile",
	"refile",
	"group",
	"envelope",
	"main",
	"limit",
	"name",
];

/** The rows this action takes out, by itself or as the undo of what made them. */
function goneBy(action: Action, about: readonly (Saved | undefined)[]) {
	const route = action.route.join(".");
	if (route === "accounts.delete") return [(action.input as { id: string }).id];
	if (route === "categories.delete")
		return [(action.input as { params: { id: string } }).params.id];
	// The leg that booked a typed balance goes when that is taken back.
	if (route === "accounts.undoBalance") {
		const { token } = action.input as { token: string };
		const { legId } = JSON.parse(token).value as { legId: string | null };
		return legId ? [legId] : [];
	}
	const isOut = ["delete", "bulkDelete", "undo"].some(
		(name) => route === `expenses.${name}`,
	);
	return isOut ? about.flatMap((one) => (one ? [one.id] : [])) : [];
}

/** One write, asked again with the same key until it is answered, as the outbox does. */
export async function act(
	r: Round,
	phone: Phone,
	through?: ProtectedStore,
	only?: string,
) {
	const kind = only ?? r.dice.pick([...KINDS, "expense", "undo"]);
	const draft =
		(await DRAFTS[kind]?.(r, phone)) ??
		((await DRAFTS.expense?.(r, phone)) as Draft);
	const { what, action, target, other, told } = draft;
	// Putting a row back takes nothing out.
	const going =
		what === "undo of a delete" ? [] : goneBy(action, [target, other]);
	for (const id of going) r.watch.goes(id);
	const store = () => through ?? phone.store;
	for (;;) {
		let out: Awaited<ReturnType<ProtectedStore["write"]>> | undefined;
		const lives = await survives(async () => {
			out = await store().write(action);
		});
		// A task may outlive the step it was started in, and never starts the app.
		if (!lives && (r.inside > 0 || through)) {
			// It may be kept: nobody was told.
			for (const one of [target, other]) if (one) one.unsure = true;
			for (const id of going) r.watch.went(id);
			r.never.delete(String((action.input as { id?: string }).id));
			// Nobody uses an app that died.
			if (!through) await start(phone);
			return;
		}
		if (!lives) await start(phone);
		if (!out) continue;
		const id = out.ok ? madeIn(out.value) : undefined;
		note(
			r,
			phone,
			`${through ? "task " : ""}${what} ${short(action.key)} ${target ? `of ${short(target.id)}` : ""} ${out.ok ? `ok ${short(id)}` : out.error.code}`,
		);
		if (!out.ok) return;
		for (const id of going) r.watch.went(id);
		await told(
			(out.value ?? {}) as Parameters<Draft["told"]>[0],
			id ?? "",
			store(),
		);
		const one = kind === "expense" && id ? r.saved.get(id) : undefined;
		// It did not die in the write, and nobody would notice if it did in this look.
		phone.faults.crashIn = undefined;
		if (one) one.rate = (await shown(store(), one.id)) ?? undefined;
		return;
	}
}
async function shown(store: ProtectedStore, id: string) {
	const out = await store
		.read({ route: ["test", "expense"], input: { id } })
		.catch(() => null);
	return out?.ok ? String((out.value as SealedRow["row"]).exchangeRate) : null;
}

/** The rows a record is, or is part of. */
function rowsAbout(r: Round, record: string): string[] {
	const { id, expenseId, transferId } = r.past.rows.get(record) ?? {};
	return [id, expenseId, transferId].filter((x) => typeof x === "string");
}

/** The rows a phone says it lists again for this undo. */
const listedBy = async (phone: Phone, key: string) =>
	(await phone.issues()).find(
		(i): i is Extract<Issue, { kind: "set_aside" }> =>
			i.id === key && i.kind === "set_aside",
	)?.rows;

/** The person kept a choice and thinks again: it is listed as before, so nothing is decided. False: that was refused, and it stays kept. */
async function takeBack(
	r: Round,
	kept: Kept,
	{ isNow = false }: { isNow?: boolean } = {},
): Promise<boolean> {
	const { by: phone, rows } = kept;
	let isRefused = false;
	const isAtOnce = isNow && kept.isAlone && r.dice.chance(0.5);
	if (!isAtOnce && r.dice.chance(0.7)) await sync(r, phone);
	const input = { token: kept.undo };
	const action = { ...r.w.action("x", input), route: ["sync", "undo"] };
	// A task may still be at it.
	await Promise.all(r.tasks.splice(0));
	// Nobody writes beside it, so all that changed is its doing. Nor beside the
	// look before it, in which an app may sleep as well.
	r.inside++;
	const before = await ledgerOn(phone);
	const isPartial = await phone.store.isPartial().catch(() => true);
	if (!r.calm && r.dice.chance(0.1)) phone.faults.crashIn = r.dice.below(4);
	const lives = await survives(async () => {
		const out = await phone.store.write(action);
		phone.faults.crashIn = undefined;
		const after = await ledgerOn(phone);
		note(r, phone, `undoes the keep: ${out.ok ? "ok" : out.error.code}`);
		isRefused = !out.ok;
		if (!out.ok) return void (await mayRefuse(r, kept, out.error.code, before));
		const listed = await listedBy(phone, action.key);
		if (!listed) throw new Error("A choice undone is not listed");
		const isOthers = (rowId: string) =>
			r.keeps.some((k) => k.by !== phone && namesIn(k, rowId)) ||
			!!writerOf(r, rowId, rows)?.touched.has(otherThan(r, phone)) ||
			// The person had brought it back by the undo of its deletion.
			!!writerOf(r, rowId, rows)?.undoneBy.some((u) => u.back) ||
			// The server has it by a write from before the Keep, which a restore
			// brought back: the Keep found it there, and put nothing in.
			rows.some(
				(x) => x.rowId === rowId && r.lineage.hadBefore(x.record, kept.writes),
			);
		const isChosen = (k: Kept, id: string) =>
			[...chosenIn(k), ...changedIn(k)].some((name) => name.endsWith(`:${id}`));
		const mayStay = (rowId: string) =>
			isPartial ||
			r.keeps.some((k) => k !== kept && k.by === phone && isChosen(k, rowId));
		// Nor is an entry that a restore brought back since, whose leg nobody could read.
		const isHurt = (rowId: string) =>
			r.restores > kept.restores &&
			[...r.hurt].some((id) => rowsAbout(r, id).includes(rowId));
		const isKept = (rowId: string) =>
			isHurt(rowId) ||
			r.keeps.some(
				(k) => k !== kept && k.by === phone && !k.isOver && isChosen(k, rowId),
			);
		const how = { listed, isAtOnce, isOthers, mayStay, isKept };
		const said =
			wrongUndo(kept, before, after, how) ??
			(isNow ? r.units.undone(kept.before, after) : null);
		if (said) throw new Error(`The undo of a keep ${said}`);
		kept.isOver = true;
		r.watch.owesAgain(phone, rows);
		r.seen.undoes(rows);
		for (const { table, rowId } of listed) {
			const isIn = (all: readonly SealedRow[]) =>
				all.some((x) => x.table === table && x.row.id === rowId);
			// With the accounts and the category it brought.
			if (isIn(before) && !isIn(after))
				for (const does of [r.watch.goes, r.watch.went]) does(rowId);
		}
		for (const { rowId } of rows) delete r.saved.get(rowId)?.goneBy;
	});
	r.inside--;
	if (lives) return !isRefused;
	note(r, phone, "died in the undo of a keep");
	await start(phone);
	// Nobody was told whether it was.
	kept.isOver = true;
	r.seen.undoes(rows);
	for (const { rowId } of rows) {
		const one = r.saved.get(rowId);
		if (one) one.unsure = true;
	}
	return true;
}
export const otherThan = (r: Round, phone: Phone) =>
	r.phones.find((x) => x !== phone) as Phone;
const namesIn = ({ rows }: Pick<Kept, "rows">, id: string) =>
	rows.some((x) => x.rowId === id);
/** The write that made this row, or what it is part of. */
function writerOf(r: Round, rowId: string, rows: readonly SetAsideRow[]) {
	const mine = rows.find((x) => x.rowId === rowId)?.mine;
	return r.saved.get(String(mine?.expenseId ?? mine?.transferId ?? rowId));
}

/** An undo that is refused leaves the choice kept, so the person has to be able to see why. */
async function mayRefuse(
	r: Round,
	kept: Kept,
	code: string,
	now: readonly SealedRow[],
	isLater = false,
): Promise<void> {
	if (kept.isOver && code === "undo_not_valid") return;
	// Its cache was cleared, and it is not all here yet.
	if (code === "not_ready" && !(await isReady(kept.by))) return;
	// Of an upload whose answer was lost the refusal is told when it is found to be
	// stored: what nobody could read when it ran may be whole again by then.
	const wasHurt = readBy(kept).some((name) => {
		const [table = "", rowId = ""] = name.split(/:(.*)/);
		return r.hurt.has(recordId(p, r.w.keys, table, rowId));
	});
	const how = {
		code,
		// Also while its own good copy is on its way back.
		isPartial:
			(await kept.by.store.isPartial()) ||
			(await isHurt(kept.by)) ||
			(isLater && wasHurt),
		isOthers: r.keeps.some(
			(k) => k.by !== kept.by && kept.rows.some((x) => namesIn(k, x.rowId)),
		),
		standing: r.keeps.filter(
			(k) => k !== kept && k.by === kept.by && !k.isOver,
		),
		rots: r.rots,
		isLater,
		isRestored: r.restores > kept.restores,
		isAlone: kept.isAlone,
		takenBack: r.keeps.filter(
			(k) => isLater && k !== kept && k.by === kept.by && k.isOver,
		),
	};
	const why = reasonAgainst(kept, now, how);
	const what = kept.rows.map((x) => `${x.change} ${x.table} ${short(x.rowId)}`);
	if (!why)
		throw new Error(`The undo of a keep is refused: ${code} of ${what}`);
	note(r, kept.by, `  as ${why}`);
}
/** A Keep that is refused leaves the choice listed for good, unless the person can see what is in its way. */
async function mayNotKeep(
	r: Round,
	phone: Phone,
	{ id, rows }: Pick<Aside, "id" | "rows">,
	code: string,
	now: readonly SealedRow[],
): Promise<void> {
	if (code === "not_ready" && !(await isReady(phone))) return;
	// Decided by something since the list was read: another choice that was kept
	// had all of it, or the undo that listed it was refused after all.
	const isThere = (await phone.issues()).some(
		(i) => i.id === id && i.kind === "set_aside",
	);
	if (code === "not_listed" && !isThere) return;
	const held = new Map(await phone.cache().entries("record:"));
	const said = reasonAgainstKeep(rows, now, {
		code,
		copies: await copiesFor(phone, id),
		isUnread(name, isShown) {
			const [table = "", rowId = ""] = name.split(/:(.*)/);
			const text = held.get(`record:${recordId(p, r.w.keys, table, rowId)}`);
			const { bad, fix, p: payload } = text ? JSON.parse(text) : {};
			if (!isShown) return !!bad || payload?.givenUp === true;
			return !!bad && !fix;
		},
	});
	if (said) return note(r, phone, `  as ${said}`);
	const what = rows.map((x) => `${x.change} ${x.table} ${short(x.rowId)}`);
	throw new Error(`A keep is refused: ${code} of ${what}`);
}
/** The rows this choice has copies of. */
async function copiesFor(phone: Phone, id: string): Promise<SealedRow[]> {
	const entries = await phone.actions.entries("aside:");
	const all = entries.map(([, text]) => JSON.parse(text) as Aside);
	return all
		.filter((one) => one.id === id)
		.flatMap(({ parents }) =>
			parents.map(({ table, row }) => ({ table, row })),
		);
}
/** Whether it holds a record it could not read. */
const isHurt = async (phone: Phone) =>
	(await phone.cache().entries("record:")).some(([, text]) =>
		["altered", "unreadable"].includes(JSON.parse(text).bad),
	);
/** All is here, under a head it has: without its cache a phone may be given an older one only, which waits for the person's word. */
const isReady = async (phone: Phone) =>
	(await isWhole(phone)) &&
	!(await phone.store.isUnsure()) &&
	!(await phone.issues()).some((i) => i.kind === "older");
/**
 * The undo of a Keep was refused when it was sent, so the Keep stands, and with it
 * the version the person chose. Also when the app died in the sync that found out.
 */
function standsAfterAll(r: Round, issue: Issue) {
	if (issue.kind !== "refused" || issue.action.route.join(".") !== "sync.undo")
		return;
	const { token } = issue.action.input as { token?: string };
	const kept = r.keeps.find((k) => k.undo === token);
	for (const { rowId, change } of kept?.rows ?? []) {
		const one = change === "edited" ? r.saved.get(rowId) : undefined;
		if (one) one.judged = true;
	}
}
/** The same of one that was told as done, and refused when it was sent. */
async function mayRefuseLater(r: Round, phone: Phone, issue: Issue) {
	if (issue.kind !== "refused") return;
	const { action, error } = issue;
	if (action.route.join(".") === "sync.keep") {
		const choice = { ...(action.input as Aside), id: issue.id };
		const now = await ledgerOn(phone);
		return mayNotKeep(r, phone, choice, error.code, now);
	}
	const { token } = action.input as { token?: string };
	const kept = r.keeps.find((k) => k.undo === token);
	if (action.route.join(".") !== "sync.undo" || !kept) return;
	delete kept.isOver;
	await mayRefuse(r, kept, error.code, await ledgerOn(phone), true);
}

/** Whether they asked for a deleted row elsewhere, by an undo or a Keep: that may be sent after its deletion is kept here. */
async function isAskedBack(r: Round, one: Saved): Promise<boolean> {
	if (one.undoneBy.some((u) => u.back)) return true;
	for (const phone of r.phones)
		for (const [, text] of await phone.actions.entries("action:")) {
			const { action, sentAt } = JSON.parse(text);
			const rows: SetAsideRow[] = action?.input?.rows ?? [];
			if (
				!sentAt &&
				rows.some((x) => x.rowId === one.id && x.change === "added")
			)
				return true;
		}
	return false;
}

/** Whether something about one of these rows waits to be sent, on any phone: that may be a deletion. */
async function isOnItsWay(
	r: Round,
	rows: readonly SetAsideRow[],
): Promise<boolean> {
	for (const phone of r.phones)
		for (const [, text] of await phone.actions.entries("action:")) {
			const { action, sentAt } = JSON.parse(text);
			if (action && !sentAt && rows.some((x) => text.includes(x.rowId)))
				return true;
		}
	return false;
}

/** Every row as the phone shows it. */
async function ledgerOn(phone: Pick<Phone, "store">): Promise<SealedRow[]> {
	const out = await phone.store.read({ route: ["test", "ledger"], input: {} });
	return out.ok ? (out.value as SealedRow[]) : [];
}

/** What the list carried of a balance in question. */
const seenIn = (issue: Issue) =>
	issue.kind === "check_balance" ? issue.seen : undefined;

/** The person decides over what is listed. */
export async function decide(r: Round, phone: Phone, keeps: number) {
	for (const issue of await phone.issues()) {
		if (r.only && issue.kind !== r.only) continue;
		if (issue.kind === "refused") continue;
		if ("discarding" in issue && issue.discarding === "refused") continue;
		const isKept = issue.kind === "set_aside" && r.dice.chance(keeps);
		let undo: string | undefined;
		let isRefused = false;
		const asked = issue.kind === "check_balance" ? issue.account.id : null;
		if (asked) r.asked.add(asked);
		const accept = asked && (await r.balances.wordOn(phone, asked));
		const before = isKept ? await ledgerOn(phone) : [];
		// A task that is still at it from before writes beside it too.
		const naps = r.tasks.length > 0 ? -1 : r.naps;
		const lives = await survives(async () => {
			if (!isKept)
				return void (await phone.store
					.discard(issue.id, issue.kind, seenIn(issue))
					.then((answer) => {
						// Its task heard of a restore since the list was read: asked again.
						if (answer === "changed_since") isRefused = true;
					})
					.catch(async (error) => {
						// Asleep between the list and the tap: then the list says so by now.
						// One id may be two issues: a damaged account, and the question on it.
						const now = (await phone.issues()).find(
							(i) => i.id === issue.id && i.kind === issue.kind,
						);
						isRefused =
							error instanceof DiscardRefused &&
							(!now || !("discarding" in now) || now.discarding === "refused");
						if (!isRefused) throw error;
					}));
			const out = await phone.store.retry(issue.id, issue.kind);
			undo = out.ok ? (out.value as { undo: string }).undo : undefined;
			isRefused = !out.ok;
			// As it is now: a task may have taken a row out while it was kept.
			if (!out.ok && issue.kind === "set_aside") {
				const now = await ledgerOn(phone);
				await mayNotKeep(r, phone, issue, out.error.code, now);
			}
		});
		if (isRefused && !isKept) continue;
		// Also when the app died in it: the word may have been taken.
		if (accept) accept();
		if (issue.kind === "set_aside" && !isRefused) {
			r.watch.decide(phone, issue.rows, isKept);
			r.seen.decide(issue.rows, isKept);
			// An expense that is deleted takes its leg along without naming it.
			const isGoing = await isOnItsWay(r, issue.rows);
			for (const { rowId, record, change } of issue.rows) {
				if (change !== "removed") continue;
				if (isKept)
					for (const does of [r.watch.goes, r.watch.went]) does(rowId);
				else if (!isGoing) r.watch.stays(phone, rowId, record);
			}
		}
		note(
			r,
			phone,
			`${isKept ? "keeps" : "drops"} ${issue.kind} ${short(issue.id)} ${issue.kind === "set_aside" ? issue.rows.map((x) => `${x.change} ${x.table} ${short(x.rowId)}`) : ""}`,
		);
		const after = lives && isKept ? await ledgerOn(phone) : [];
		if (lives && isKept && !isRefused) {
			const said = r.units.kept(phone, before, after);
			if (said) throw new Error(`Phone ${r.phones.indexOf(phone)}: ${said}`);
		}
		if (!lives) await start(phone);
		await look(
			r,
			phone,
			"discarding" in issue && issue.discarding === "takes_servers",
		);
		// The server's copy of a record is taken with all that belongs to it.
		if ("discarding" in issue && issue.discarding === "takes_servers")
			for (const id of rowsAbout(r, issue.id)) {
				const one = r.saved.get(id);
				if (one) one.letGo = true;
			}
		// A discard the app died in may have gone through.
		if (issue.kind !== "set_aside") continue;
		const kept: Kept | undefined = undo
			? {
					id: issue.id,
					by: phone,
					rows: issue.rows,
					undo,
					before,
					after,
					isAlone: naps === r.naps,
					restores: r.restores,
					writes: r.lineage.count(),
				}
			: undefined;
		if (kept) r.keeps.push(kept);
		if (kept && r.dice.chance(0.3))
			if (await takeBack(r, kept, { isNow: true })) continue;
		const isGone = !(await phone.issues()).some((i) => i.id === issue.id);
		for (const { rowId, change, mine } of isGone ? issue.rows : []) {
			// A leg that is kept brings back what it is part of, though that was deleted.
			const whole = r.saved.get(String(mine?.expenseId ?? mine?.transferId));
			if (whole && isKept && change === "added") {
				whole.kept = true;
				// As it was with that leg, whatever was edited before it was deleted.
				if (whole.undoneBy.length > 0) whole.judged = true;
				delete whole.goneBy;
			}
			const one = r.saved.get(rowId);
			if (one) one.judged = true;
			if (one) delete one.goneBy;
			if (one && isKept && change === "removed" && !(await isAskedBack(r, one)))
				one.goneBy = { by: phone, key: keepKeyOf(issue.id) };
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
	/** Rows of kept choices no phone was told are stored. */
	const keptAgain = new Set<string>();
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
				if (!action || sentAt) continue;
				actions.add(action.key);
				if (action.route.join(".") !== "sync.keep") continue;
				for (const { rowId, change } of action.input.rows as SetAsideRow[])
					if (change === "added") keptAgain.add(rowId);
			}
	}
	// A leg that names its expense is no copy of it, and an edit goes on a row that is there.
	const isSetAside = (id: string) =>
		texts.some((text) => {
			const { rows: lost, parents } = JSON.parse(text) as Aside;
			return (
				lost.some((x) => x.rowId === id && x.change !== "edited") ||
				parents.some((x) => x.id === id)
			);
		});
	for (const one of r.saved.values()) {
		const { id, key, undoneBy, goneBy } = one;
		// Once it was sent, the word that it goes can be lost like any other.
		if (goneBy && !actions.has(goneBy.key)) delete one.goneBy;
		if (undoneBy.some((u) => u.back)) one.loose = true;
		for (const edit of one.edits) {
			const isAt = (all: Record<string, SealedRow>) =>
				Object.values(all).some(({ row }) => row.title === edit.title);
			if (
				!actions.has(edit.key) &&
				!rows.some(isAt) &&
				!texts.some((text) => saysTitle(text, edit.title))
			)
				edit.gone = true;
		}
		const isHere = actions.has(key) || rows.some((all) => wrote(all, id) > 0);
		if (!isHere && !isSetAside(id)) one.letGo = true;
		// Nor can the word that it was undone, when a restore brought it back.
		// One nobody can read is there all the same.
		const isThere = ["Expense", "Transfer"].some((table) =>
			r.lineage.isThere(recordId(p, r.w.keys, table, id)),
		);
		const isKnown =
			(wrote(onServer, id) === 0 && !isThere) ||
			deleted.has(id) ||
			undoneBy.some((u) => actions.has(u.key));
		if (undoneBy.length > 0 && !isKnown && !isSetAside(id)) one.kept = true;
		// The known limit: the phone that made it was never told that it is stored,
		// and sends it again, over a deletion the restore took.
		const isSentAgain = actions.has(key) || keptAgain.has(id);
		if (undoneBy.length === 0 || !isSentAgain || wrote(onServer, id) > 0)
			continue;
		r.watch.wantsBack(id);
		// Then the deletion comes again as well, and finds nothing if it comes first.
		if (undoneBy.some((u) => actions.has(u.key))) {
			one.loose = true;
			continue;
		}
		one.kept = true;
		r.tally.limits.push("a deletion that was lost");
	}
}
/** Whether a row in this JSON, or in JSON within it, has the title: a short one alone is in many an id. */
const saysTitle = (text: string, title: string) =>
	new RegExp(`title\\\\*":\\\\*"${title}\\\\*"`).test(text);
const isWhole = async (phone: Phone) =>
	(await phone.cache().entries("feed")).some(
		([, feed]) => JSON.parse(feed).complete,
	);
const opened = async (w: World) => (await w.fresh()).rows();

/** A known limit: a restore took a leg that nobody could read by then, and the account comes back with its money moved. */
const UNREAD_LEG = "an account that counts a leg nobody could read";
/** The amounts of the damaged legs, by account. */
function hurtLegs({ hurt, past }: Round): Map<string, number[]> {
	const legs = new Map<string, number[]>();
	for (const record of hurt) {
		const { accountId, amount } = past.rows.get(record) ?? {};
		if (!accountId) continue;
		const id = String(accountId);
		legs.set(id, [...(legs.get(id) ?? []), Number(amount)]);
	}
	return legs;
}

/**
 * What a restore can do to an edit, and to a word on a loss (E and T2 of
 * docs/roadmap/plan-content-binding.md, section 2): either makes the round wrong.
 * An excuse is a needless question that is known to come (threat-model.md, 6).
 */
async function lookAtSeen(
	r: Round,
	phone: Phone,
	isDeciding: boolean,
): Promise<void> {
	const { lost, needless, excuse } = await r.seen.look(phone, isDeciding);
	if (excuse) r.tally.limits.push(excuse);
	// Deleted on this very phone, which never heard that this was stored, and a
	// restore took the row: it is as they asked.
	const row = r.past.rows.get(lost?.record ?? "");
	const isAsAsked =
		lost?.what.startsWith("added ") &&
		r.saved
			.get(String(row?.id))
			?.undoneBy.some((u) => u.by === phone && !u.back);
	const what =
		(lost && !isAsAsked && `lost without a word ${lost.what}`) ||
		(needless && !excuse ? `lists for nothing ${needless}` : undefined);
	if (!what) return;
	note(r, phone, what);
	throw new Error(`Phone ${r.phones.indexOf(phone)}: ${what}`);
}

/** Whatever a phone held is there, listed or decided on, and no balance is off without a word. */
export async function look(r: Round, phone: Phone, isDeciding = false) {
	if (r.phones.includes(phone)) await lookAtSeen(r, phone, isDeciding);
	const said =
		(await r.watch.look(phone, isDeciding)) ??
		(await r.balances.look(phone, r.restored ? hurtLegs(r) : new Map()));
	if (r.balances.isShort()) r.tally.limits.push(UNREAD_LEG);
	if (!said) return;
	const n = r.phones.indexOf(phone);
	throw new Error(`${n < 0 ? "A new phone" : `Phone ${n}`}: ${said}`);
}

/** What an undo listed again is no loss that was found. */
const isListedByUndo = async (phone: Phone, id: string) =>
	(await phone.actions.entries(`aside:${id}`)).some(
		([, text]) => JSON.parse(text).undone,
	);

/**
 * A row that somebody deleted is only listed beside one that is lost: as a part
 * of a new row, which would come back without it, or as what such a part belongs
 * to. Beside a change of a row the server still has it is a leg somebody took out.
 */
async function isOfUse(
	r: Round,
	phone: Phone,
	rows: readonly SetAsideRow[],
	/** The writes that waited here: one that deletes a row goes out in the same sync, after the row was listed. */
	waiting: readonly string[],
) {
	// Then a deletion may say that it is older than the row, and the person is asked.
	if (r.turnedBack) return;
	const deleted: SetAsideRow[] = [];
	const isGoing = ({ rowId, mine }: SetAsideRow) =>
		[rowId, mine?.expenseId, mine?.transferId].some(
			(id) => id && waiting.some((text) => text.includes(String(id))),
		);
	for (const row of rows)
		if (!isGoing(row) && (await r.watch.isNeedless(phone, row)))
			deleted.push(row);
	const lost = rows.filter((x) => x.change === "added" && !deleted.includes(x));
	const isPartOf = (part: SetAsideRow, { rowId }: SetAsideRow) =>
		[part.mine?.expenseId, part.mine?.transferId].includes(rowId);
	// With what is allowed by one the next may be: a leg brings its expense, and that its fee.
	for (const row of lost)
		for (const other of [...deleted])
			if (isPartOf(other, row) || isPartOf(row, other))
				lost.push(...deleted.splice(deleted.indexOf(other), 1));
	if (deleted.length === 0) return;
	const what = deleted.map((x) => `${x.table} ${short(x.rowId)}`);
	throw new Error(`Listed, though it was deleted: ${what}`);
}

export async function sync(r: Round, phone: Phone) {
	const { dice: d } = r;
	// A choice that is kept and then refused is listed again: it is known.
	const asides = await phone.actions.entries("aside:");
	const known = new Set([
		...(await phone.issues()).map(({ id }) => id),
		...asides.map(([key]) => key.slice("aside:".length)),
	]);
	// Under a head it cannot read a phone has not dealt with a restore yet.
	const isUnsure = await phone.store.isUnsure().catch(() => true);
	const isInStep = !isUnsure && (r.since.get(phone) ?? 0) === r.restores;
	const waiting = (await phone.actions.entries("action:")).flatMap(
		([, text]) => {
			const { action, sentAt } = JSON.parse(text);
			return action && !sentAt ? [text] : [];
		},
	);
	const isArmed = !r.calm && d.chance(0.25);
	if (isArmed) phone.faults.crashIn = d.below(30);
	let isWhole = false;
	const lives = await survives(async () => {
		const { status, sent, issues } = await phone.sync();
		const listed = await phone.issues();
		for (const issue of isInStep ? listed : [])
			if (
				issue.kind === "set_aside" &&
				!known.has(issue.id) &&
				!(await isListedByUndo(phone, issue.id))
			)
				await isOfUse(r, phone, issue.rows, waiting);
		for (const issue of listed) {
			if (!known.has(issue.id)) await mayRefuseLater(r, phone, issue);
			standsAfterAll(r, issue);
			for (const one of r.saved.values())
				if (issue.kind === "refused" && one.key === issue.id)
					one.wasRefused = true;
			// It could not be kept by the time it was sent, and waits to be decided.
			for (const kept of r.keeps)
				if (kept.by === phone && kept.id === issue.id) kept.isOver = true;
		}
		const what = listed.map(
			(i) =>
				`${i.kind} ${short(i.id)}${"discarding" in i ? ` ${i.discarding}` : ""}`,
		);
		note(r, phone, `sync ${status}, ${sent} sent, ${issues} listed ${what}`);
		isWhole = status === "ok";
		if (isWhole) r.since.set(phone, r.restores);
	});
	if (!lives) note(r, phone, "died in a sync");
	// Dead at its very last step, a sync still answers.
	const died = !lives || (isArmed && phone.faults.crashIn === undefined);
	phone.faults.crashIn = undefined;
	if (died || (!r.calm && d.chance(0.2))) await start(phone);
	await look(r, phone);
	if (isWhole) r.watch.tookIn(phone);
}

export interface Backup {
	wires: Awaited<ReturnType<World["pulled"]>>;
	server: ReturnType<Lineage["backup"]>;
}
/** The server goes back to it, and no phone has heard of that. */
export async function putBack(r: Round, { wires, server }: Backup) {
	// No task is still at it, which may take in what the restore then takes.
	await Promise.all(r.tasks.splice(0));
	// Nor has a restored server a transaction open.
	await r.release?.();
	r.release = null;
	for (const phone of r.phones) {
		await look(r, phone);
		await r.units.beforeLoss(phone);
	}
	await r.w.restore(wires);
	r.lineage.restored(server);
	r.restored = true;
	r.restores++;
	note(r, null, "restored");
	await mourn(r);
}
async function restore(r: Round, backup: Backup) {
	await putBack(r, backup);
	// One phone hears of it first, and changes what the other one still has.
	if (r.dice.chance(0.4)) return;
	const first = r.dice.pick(r.phones);
	await sync(r, first);
	await act(r, first, undefined, r.dice.chance(0.6) ? "delete" : "edit");
	await sync(r, first);
}

/** A dump is of one moment: nobody writes meanwhile, or holds the feed back. */
export async function backUp(r: Round): Promise<Backup> {
	// The task beside an app that slept may still be at it, and do both.
	await Promise.all(r.tasks.splice(0));
	await r.release?.();
	r.release = null;
	const wires = await r.w.pulled();
	const head = headId(p, r.w.keys);
	if (!wires.some(({ id }) => id === head)) throw new Error("Half a dump");
	return { wires, server: r.lineage.backup() };
}

/**
 * A restore takes a deletion, and the disk what it was about, while the other
 * phone has a good copy that goes back later: by chance alone that hardly meets.
 */
async function loseDeletion(r: Round, phone: Phone) {
	for (const one of [...r.phones, phone]) await sync(r, one);
	// While the feed is held back it does not give the whole vault.
	if (r.release) return;
	const backup = await backUp(r);
	await act(r, phone, undefined, "delete");
	await sync(r, phone);
	await restore(r, backup);
	await sync(r, phone);
	await damage(r, phone);
}

/**
 * An account is opened and used, or a category, and a restore takes it, its
 * entries or its deletion: by chance alone that hardly meets with a low balance
 * on the way, or with two choices that use one row.
 */
async function loseWhatIsUsed(r: Round, phone: Phone) {
	const { dice: d } = r;
	for (const one of r.phones) await sync(r, one);
	if (r.release) return;
	const what = d.pick(["account", "account", "category", "group"]);
	const isAccount = what === "account";
	const backups = [await backUp(r)];
	const steps = isAccount
		? ["open", "transfer", "expense", "transfer"]
		: what === "category"
			? ["file", "expense", "expense", "expense"]
			: ["group", "envelope", "main", "limit", "name"];
	for (const step of steps) {
		await act(r, phone, undefined, step);
		await sync(r, phone);
		if (r.release) return;
		if (d.chance(isAccount ? 0.5 : 0.2)) backups.push(await backUp(r));
	}
	const goes = isAccount ? "shut" : "unfile";
	// Nothing here deletes a group.
	if (what !== "group" && d.chance(isAccount ? 0.4 : 0.2)) {
		backups.splice(0, backups.length, await backUp(r));
		await act(r, phone, undefined, goes);
		await sync(r, phone);
	}
	const backup = d.pick(backups);
	await restore(r, backup);
	await sync(r, phone);
	await decide(r, phone, 0.9);
	if (d.chance(0.5)) await sync(r, phone);
	const next = d.pick(["goes", "goes", "again", "nothing"]);
	if (next === "goes" && what !== "group") await comeAndGo(r, phone, goes);
	if (next === "again") {
		// And once more, so one row is kept twice.
		await sync(r, phone);
		await restore(r, backup);
		await sync(r, phone);
		await decide(r, phone, 0.9);
	}
	// Whatever order the person thinks again in.
	const mine = r.keeps.filter((k) => k.by === phone && !k.isOver).slice(-4);
	for (const kept of mine.sort(() => (d.chance(0.5) ? 1 : -1)))
		if (d.chance(0.6)) await takeBack(r, kept);
}

/** What two kept choices use is deleted, and is back with all that used it: by an undo, or by another restore. */
async function comeAndGo(r: Round, phone: Phone, goes: "shut" | "unfile") {
	const { dice: d } = r;
	await sync(r, phone);
	if (goes === "unfile" && d.chance(0.5)) {
		await act(r, phone, undefined, "unfile");
		if (d.chance(0.5)) await sync(r, phone);
		return act(r, phone, undefined, "refile");
	}
	if (r.release) return;
	const backup = await backUp(r);
	const other = otherThan(r, phone);
	await sync(r, other);
	await act(r, other, undefined, goes);
	for (const one of [other, phone]) await sync(r, one);
	await restore(r, backup);
	for (const one of [phone, other]) {
		await sync(r, one);
		// Mostly let go of, so what is there now stays.
		await decide(r, one, 0.2);
	}
	await sync(r, phone);
}

/**
 * One phone changed an entry, and a restore took that. The other one deletes the
 * entry, and may take that back, or the account it is in, and the head is
 * damaged before the first one hears of any of it.
 */
async function loseEdit(r: Round, phone: Phone) {
	const { dice: d } = r;
	const other = otherThan(r, phone);
	if (d.chance(0.5)) await act(r, other, undefined, "open");
	await act(r, other, undefined, "expense");
	for (const one of [other, phone, other]) await sync(r, one);
	if (r.release) return;
	const one = [...r.saved.values()].filter(isLive).at(-1);
	const backup = await backUp(r);
	if (!one) return;
	const about = async (by: Phone, what: string) => {
		r.about = one;
		await act(r, by, undefined, what);
		r.about = undefined;
	};
	await about(phone, "edit");
	await sync(r, phone);
	await restore(r, backup);
	await sync(r, other);
	if (d.chance(0.6) && isLive(one)) {
		await about(other, "delete");
		if (d.chance(0.6)) await about(other, "undo");
	} else await act(r, other, undefined, "shut");
	await sync(r, other);
	const head = headId(p, r.w.keys);
	if (d.chance(0.7)) {
		await r.w.backend.damage(head);
		r.hurt.add(head);
		note(r, null, "damaged the head");
	}
	await sync(r, phone);
	await sync(r, other);
	await decide(r, other, 0.5);
	for (const x of [other, phone]) await sync(r, x);
	await decide(r, phone, 0.9);
}

/**
 * An edit is lost in a restore, and before its phone hears of that another one
 * edits the same row later, or deletes it. Its record may be damaged since.
 */
async function loseToLater(r: Round, phone: Phone) {
	const { dice: d } = r;
	const other = otherThan(r, phone);
	await act(r, other, undefined, "expense");
	for (const one of [other, phone, other]) await sync(r, one);
	if (r.release) return;
	const one = [...r.saved.values()].filter(isLive).at(-1);
	if (!one) return;
	const backup = await backUp(r);
	const about = async (by: Phone, what: string) => {
		r.about = isLive(one) ? one : undefined;
		await act(r, by, undefined, what);
		r.about = undefined;
		await sync(r, by);
	};
	await about(phone, "edit");
	await restore(r, backup);
	await sync(r, other);
	for (let n = d.pick([1, 2, 3]); n > 0; n--) await about(other, "edit");
	const record = recordId(p, r.w.keys, "Expense", one.id);
	const isThere = (await r.w.pulled()).some(({ id }) => id === record);
	if (r.rots && isThere && d.chance(0.4)) {
		await r.w.backend.damage(record);
		r.hurt.add(record);
		note(r, null, `damaged ${short(record)} edited since`);
		for (let n = 0; n < 2; n++) await sync(r, other);
		await about(other, "edit");
	} else if (d.chance(0.3)) await about(other, "delete");
	for (let n = 0; n < 2; n++) await sync(r, phone);
	await decide(r, phone, 0.7);
	for (const x of [phone, other]) await sync(r, x);
}

/**
 * Many losses at once in a vault that does not add up: another record is damaged
 * with its nonce, of which this phone has no copy of that version. The person lets
 * go of all of them, and goes on writing. What they write is sent.
 */
async function discardInDoubt(r: Round, phone: Phone) {
	const d = r.more;
	const other = otherThan(r, phone);
	for (let n = d.pick([2, 3, 5]); n > 0; n--)
		await act(r, other, undefined, "expense");
	for (const one of [other, phone, other]) await sync(r, one);
	if (r.release) return;
	const some = [...r.saved.values()].filter(isLive).slice(-8);
	const backup = await backUp(r);
	const edit = async (by: Phone, one: Saved) => {
		r.about = isLive(one) ? one : undefined;
		await act(r, by, undefined, "edit");
		r.about = undefined;
	};
	for (const one of some) await edit(phone, one);
	await sync(r, phone);
	await restore(r, backup);
	await sync(r, other);
	for (const one of some) await edit(other, one);
	await act(r, other, undefined, "expense");
	await sync(r, other);
	const last = [...r.saved.values()].filter(isLive).at(-1);
	const record = last && recordId(p, r.w.keys, "Expense", last.id);
	if (record && (await r.w.pulled()).some(({ id }) => id === record)) {
		await r.w.backend.damage(record, { nonce: true });
		r.raised = true;
		r.hurt.add(record);
		note(r, null, `damaged ${short(record)} with its nonce`);
	}
	for (let n = 0; n < 2; n++) await sync(r, phone);
	// The damage stays in most, and with it the doubt.
	if (d.chance(0.7)) r.only = "set_aside";
	for (let n = 0; n < 3; n++) {
		await act(r, phone, undefined, "expense");
		await decide(r, phone, 0.1);
		await sync(r, phone);
	}
	r.only = undefined;
	const pending = async () =>
		(await phone.actions.entries("action:")).flatMap(([key, text]) => {
			const { action, sentAt } = JSON.parse(text);
			return action && !sentAt ? [key] : [];
		});
	// Not what a task of the phone writes meanwhile.
	const before = await pending();
	const { status } = await phone.sync().catch(() => ({ status: "died" }));
	const waits = (await pending()).filter((key) => before.includes(key));
	// Without a head it can take, a phone waits for the person's word on that.
	const head = headId(p, r.w.keys);
	const isHeadGood =
		(await r.w.pulled()).some(
			(x) => x.id === head && "payload" in openWire(p, r.w.keys, x),
		) &&
		!(await phone.issues()).some(
			({ id, kind }) => id === head && kind !== "withheld",
		);
	if (status === "ok" && isHeadGood && waits.length > 0)
		throw new Error(`${waits.length} changes are held back`);
}

/** A copy of no known age goes back over a damaged expense, which somebody deletes later. */
async function healAndDelete(r: Round, phone: Phone) {
	for (const one of [...r.phones, phone]) await sync(r, one);
	if (r.release) return;
	const one = r.dice.pick([...r.saved.values()].filter(isLive));
	const record = one && recordId(p, r.w.keys, "Expense", one.id);
	const backup = await backUp(r);
	if (!record || !backup.wires.some(({ id }) => id === record)) return;
	await restore(r, backup);
	// Damage gives the record a new place in the feed, and behind a transaction that
	// is open nobody is given it. A broken disk moves nothing.
	if (r.release) return;
	await r.w.backend.damage(record);
	r.hurt.add(record);
	note(r, null, `damaged ${short(record)} to be put back`);
	for (const x of [...r.phones, ...r.phones]) await sync(r, x);
	await act(r, phone, undefined, "delete");
	for (const x of [...r.phones, ...r.phones]) await sync(r, x);
}

export async function clearCache(r: Round, phone: Phone) {
	await phone.wipeCache();
	r.watch.forget(phone);
	r.seen.forget(phone);
	note(r, phone, "cache cleared");
	r.cleared.add(phone);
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
				if (!(await survives(() => other().sync()))) await start(other());
				// A balance typed there counts from now on, for whoever looks first.
				await r.balances.look(other());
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
			r.naps++;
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

export async function happen(r: Round, keepsUpTo: { backup: Backup }) {
	const { w, dice: d } = r;
	const phone = d.pick(r.phones);
	if (r.rots && d.chance(0.12)) return damage(r);
	if (r.rots && d.chance(0.06)) return visit(r);
	if (r.rots && d.chance(0.05)) return loseDeletion(r, phone);
	if (r.rots && d.chance(0.03)) return healAndDelete(r, phone);
	if (r.rots && d.chance(0.04)) return loseEdit(r, phone);
	if (r.rots && r.more.chance(0.02)) return discardInDoubt(r, phone);
	if (d.chance(0.04)) return loseWhatIsUsed(r, phone);
	if (d.chance(0.03)) return loseToLater(r, phone);
	const keeps = r.keeps.filter((k) => !k.isOver || d.chance(0.1));
	if (keeps.length > 0 && d.chance(0.12))
		return void (await takeBack(r, d.pick(keeps)));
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
		else if (what === "clock") {
			const by = d.pick([-1, 1, 24, 26, 26, 75, -24]);
			w.wait(by * 3_600_000);
			r.turnedBack ||= by < 0;
		} else {
			await clearCache(r, phone);
		}
	} else if (event === 14) {
		const isBackup = d.chance(0.5);
		// While the feed is held back it does not give the whole vault.
		if (isBackup && !r.release) keepsUpTo.backup = await backUp(r);
		if (!isBackup && d.chance(0.7)) await restore(r, keepsUpTo.backup);
	} else await decide(r, phone, 0.7);
}

/** Notes what an upload wrote, as the server stores it. */
function remember(
	r: Pick<Round, "w" | "past" | "log" | "lineage">,
	writes: Writes,
) {
	const { from, rows } = r.past;
	const wrote: string[] = [];
	for (const { id, baseVersion, ciphertext } of writes) {
		const version = baseVersion + 1;
		const wire = { id, version, ciphertext } as WireRecordDto;
		const opened = openWire(p, r.w.keys, wire);
		if (!("payload" in opened)) throw new Error("A phone wrote nonsense");
		const { mended, row } = opened.payload;
		r.lineage.wrote(id, opened.payload, version);
		const { from: copy, at } = (mended ?? {}) as { from: number; at: number };
		const base = at === version ? copy : baseVersion;
		const made = from.get(id) ?? new Map<number, ReadonlySet<number>>();
		from.set(id, made.set(version, new Set([base, ...(made.get(base) ?? [])])));
		if (row) rows.set(id, row as SealedRow["row"]);
		const { table = "head", id: gone } = opened.payload;
		const kept = row as SealedRow["row"] | undefined;
		const money = kept?.balance ?? kept?.amount ?? "";
		const name = `${table} ${short(String(kept?.id ?? gone ?? ""))} ${money}`;
		wrote.push(
			`${short(id)} v${version}${at === version ? ` from ${copy}` : ""} ${row || table === "head" ? "" : "gone "}${name}`,
		);
	}
	r.log.push(`  stored ${wrote.join(", ")}`);
}
type Writes = Parameters<World["vault"]["writes"]>[0]["writes"];

/** The disk of the server damages a record. `deciding`: one this phone lists as deleted, if there is any. */
async function damage(r: Round, deciding?: Phone) {
	const { w, dice: d } = r;
	const all = await w.pulled();
	const head = headId(p, w.keys);
	// What the person has to decide about is hurt more often than chance has it.
	const phone = deciding ?? d.pick(r.phones);
	const deletions = (await phone.issues()).flatMap((i) =>
		i.kind === "set_aside"
			? i.rows.flatMap((x) => (x.change === "removed" ? [x.record] : []))
			: [],
	);
	const listed = all.find(({ id }) => deletions.includes(id));
	const isListed = listed !== undefined && (!!deciding || d.chance(0.5));
	const id = isListed ? listed.id : d.chance(0.15) ? head : d.pick(all).id;
	const isRaised = d.chance(0.2);
	// The same byte turned over again would be whole, and no disk repairs itself.
	const hurt = all.find((wire) => wire.id === id);
	if (hurt && !("payload" in openWire(p, w.keys, hurt)) && !isRaised) return;
	r.raised ||= isRaised;
	const how = {
		...(d.chance(0.25) && { key: true as const }),
		...(isRaised && { raised: true as const }),
		// Most broken disks tell nobody: only a pull of the whole vault sees it.
		...((d.chance(0.5) || r.release) && { silent: true as const }),
	};
	await w.backend.damage(id, how);
	r.hurt.add(id);
	// Whoever cannot read a movement sees more in its envelope than there is.
	const { kind, fromEnvelopeId } = r.past.rows.get(id) ?? {};
	r.blind ||= kind !== undefined && fromEnvelopeId !== undefined;
	note(r, null, `damaged ${short(id)} ${Object.keys(how)}`);
	if (!isListed || d.chance(0.3)) return;
	// Without its cache the phone has no copy, and the person decides all the same.
	await clearCache(r, phone);
	await sync(r, phone);
	await decide(r, phone, 0.9);
}

/** A new phone joins, shows what it can, may give up what it cannot read, and is gone again. */
async function visit(r: Round, isLast = false) {
	const { w, dice: d } = r;
	const guest = w.phone();
	await guest.restart();
	const { status } = await guest.sync();
	note(r, null, `a visit: ${status}`);
	const isUnsure = await guest.store.isUnsure();
	const all = (await w.pulled()).filter(
		(wire) => "payload" in openWire(p, w.keys, wire),
	);
	const isAnyLost = (await guest.issues()).some(
		(i) => i.kind === "altered" || i.kind === "unreadable",
	);
	if ((isUnsure || isAnyLost) && !(await guest.store.isPartial()))
		throw new Error("A new phone shows less than there is and does not say so");
	const isHeadGood = all.some((wire) => wire.id === headId(p, w.keys));
	const isWithheld = (await guest.issues()).some((i) => i.kind === "withheld");
	const isKnown = r.release !== null || isWithheld || !isHeadGood;
	const shows = async () =>
		!!(await balanceOf(guest, w.id.cash).catch(() => "gone"));
	if (isUnsure && !(isKnown && (await shows())))
		throw new Error("A new phone does not show what it opened");
	if (!r.release && !isHeadGood && !isUnsure)
		throw new Error("A new phone does not say that rows may be missing");
	if (isLast || d.chance(0.7)) {
		for (const issue of await guest.issues()) {
			if (issue.kind === "check_balance") r.asked.add(issue.account.id);
			if ("discarding" in issue && issue.discarding !== "refused") {
				note(r, null, `the visitor ${issue.discarding} ${short(issue.id)}`);
				const accept =
					issue.kind === "check_balance" &&
					(await r.balances.wordOn(guest, issue.account.id));
				const answer = await guest.store.discard(
					issue.id,
					issue.kind,
					seenIn(issue),
				);
				if (accept && answer === "done") accept();
			}
		}
		await guest.sync();
	}
	await vouch(r, guest);
}

/** A receipt a phone would leave now lets no other phone drop anything these rows do not have. */
async function vouch(r: Round, phone: Phone) {
	const { w } = r;
	const receipt = await phone.store.period.receiptFor();
	const head = headId(p, w.keys);
	// The server takes it only for the head it has.
	const theirs = (await w.pulled()).find((x) => x.id === head);
	if (!receipt || r.release || theirs?.version !== receipt.head) return;
	// A host syncs first, so it knows of a restore.
	const isGuest = !r.phones.includes(phone);
	if (!isGuest && (r.since.get(phone) ?? 0) !== r.restores) return;
	const { seal } = (await confirmedIn(w.baseHost, phone.cache())).head;
	if (seal !== sealOf(theirs)) {
		// The disk took the nonce since: a commit that names the one before is refused.
		const isHurt = !("payload" in openWire(p, w.keys, theirs));
		if (isGuest || isHurt) return;
		throw new Error(`Names another head of version ${receipt.head}`);
	}
	r.tally.vouched++;
	await look(r, phone);
	for (const other of r.phones) {
		if (other === phone || !(await other.store.period.fits([receipt])))
			continue;
		const said = await r.watch.mayDrop(
			phone,
			other,
			r.phones,
			(row) =>
				[row.id, row.expenseId, row.transferId].some(
					(id) => (r.saved.get(String(id))?.undoneBy.length ?? 0) > 0,
				) ||
				r.opened.some(
					({ id, isDeleted }) =>
						isDeleted && [row.id, row.accountId].includes(id),
				),
		);
		if (said) throw new Error(`At ${receipt.head} ${said}`);
	}
}

/** Notes what is said of the server, and by whom. */
async function listen(r: Round) {
	for (const phone of r.phones)
		for (const issue of await phone.issues()) {
			const { kind } = issue;
			if (issue.kind === "check_balance") r.asked.add(issue.account.id);
			// Without its rows a phone only knows that the server is older than its mark.
			if (kind === "older" && r.cleared.has(phone)) continue;
			// Said of a damaged record, and of several whose versions moved.
			const isDamage = kind === "altered" || kind === "unreadable";
			if (r.rots && isDamage) continue;
			if (r.raised && kind === "withheld") continue;
			// Nobody can say that a restored vault is whole while its head is lost.
			const isApart = ["older", "missing", "forked"].includes(kind);
			if (r.rots && r.restored && isApart) continue;
			// Stored, answered, and lost in a restore before the next pull: it is true.
			if (r.restored && kind === "dropped") continue;
			if (ACCUSES.includes(kind)) r.tally.accused.push(kind);
		}
}

/** What is wrong at the end, or null. */
export async function verdict(r: Round): Promise<string | null> {
	const { w, phones } = r;
	const fresh = await w.fresh();
	if (r.rots && (await fresh.store.isUnsure())) return headless(r);
	const rows = await fresh.rows();
	const lost = new Set(await fresh.store.period.owed());
	r.tally.lost = lost.size;
	const all = canonicalJson(rows as never);
	for (const [n, phone] of phones.entries()) {
		const { status } = await phone.sync();
		if (status !== "ok") return `phone ${n} ends ${status}`;
		if (canonicalJson((await phone.rows()) as never) !== all)
			return `phone ${n} has other rows`;
		// The account itself may be what was lost.
		const cash = (one: Phone) =>
			balanceOf(one, w.id.cash).catch(() => (lost.size > 0 ? "lost" : "gone"));
		if ((await cash(phone)) !== (await cash(fresh)))
			return `phone ${n} shows another balance`;
	}
	const astray = await legsAstrayOn(fresh, w);
	if (astray) return astray;
	const about = new Set([...lost].flatMap((id) => rowsAbout(r, id)));
	// The leg of an expense nobody could read before a restore is in no choice,
	// and nothing in the expense says that it had one. A transfer names its
	// accounts. Nor does an expense that was deleted meanwhile and put back have it.
	const legless = hurtIn(r);
	await look(r, fresh);
	const said = await money(r, fresh, rows, lost.size + r.asked.size === 0);
	if (said) return said;
	const half = halfIn(r, rows);
	if (half) return half;
	for (const id of r.never)
		if (wrote(rows, id)) return `${id} was refused, and is stored`;
	const issues = (await Promise.all(phones.map((x) => x.issues()))).flat();
	const refused = new Set(
		issues.flatMap((i) => (i.kind === "refused" ? [i.id] : [])),
	);
	for (const issue of issues)
		if (issue.kind === "refused")
			r.tally.refused.push(
				`${issue.action.route.join(".")} ${issue.error.code}${r.restored ? " after a restore" : ""}`,
			);
	const texts = JSON.stringify([
		issues,
		...(await Promise.all(phones.map((x) => x.actions.entries("aside:")))),
	]);
	const isPure = !r.restored && !r.rots && r.cleared.size === 0;
	for (const one of r.saved.values()) {
		if (about.has(one.id)) continue;
		const isCut = isCutIn(r, rows, one);
		const isLegless = legless.has(one.id);
		const said = wrongWith(one, rows, issues, refused, { isLegless, isCut });
		if (said === HALF) r.tally.limits.push(said);
		else if (said) return `${one.kind} ${one.id}: ${said}`;
		if (said) continue;
		const more = isPure
			? wrongEdits(r, one, rows, refused, isCut)
			: lostEdit(r, one, rows, refused, texts);
		if (more) return `${one.kind} ${one.id}: ${more}`;
	}
	return null;
}

/** No envelope holds less than nothing, and the units the budget counts are where the transfers took them. */
async function money(
	r: Round,
	fresh: Phone,
	rows: Record<string, SealedRow>,
	/** No account went back from an older copy: its units went with it. */
	isExact: boolean,
): Promise<string | null> {
	const { w } = r;
	for (const id of [w.id.food, w.id.fun]) {
		const held = await fresh.read<number>("budget.held", { id });
		if (held < 0 && !r.blind) return `an envelope holds ${held}`;
	}
	if (!r.counts || !isExact) return null;
	const of = (table: string) =>
		Object.values(rows).flatMap((x) => (x.table === table ? [x.row] : []));
	const moved = (side: "From" | "To", id: string) =>
		of("Transfer").reduce(
			(sum, t) =>
				t[side === "From" ? "fromAccountId" : "toAccountId"] === id
					? sum + Number(t[`counted${side}Units`] ?? 0)
					: sum,
			0,
		);
	for (const [id, units] of [
		[w.id.cash, COUNTED - moved("From", w.id.cash)],
		[w.id.bank, moved("To", w.id.bank)],
	] as const) {
		const stored = of("AssetAccount").find((a) => a.id === id)?.countedUnits;
		if (Number(stored) !== units)
			return `an account counts ${stored}, its transfers say ${units}`;
	}
	return null;
}

/** The edit that should stand, and the one its phone kept last: the app and its task may edit one row in the same moment. */
function newestOf(one: Saved, refused: ReadonlySet<string>): Edited[] {
	const all = one.edits.filter(({ key, gone }) => !gone && !refused.has(key));
	const [newest] = [...all].sort((a, b) => (a.at < b.at ? 1 : -1));
	if (!newest) return [];
	const last = all.filter(({ by }) => by === newest.by).at(-1) as Edited;
	return [newest, last];
}
const isFrom = (row: SealedRow["row"], newest: readonly Edited[]) =>
	newest.some(
		({ title, amount }) =>
			row.title === title && Number(row.amount) === Number(amount),
	);

/** After damage or a restore: the newest edit any phone still had is there, listed or chosen against. */
function lostEdit(
	r: Round,
	one: Saved,
	rows: Record<string, SealedRow>,
	refused: ReadonlySet<string>,
	texts: string,
): string | null {
	const row = Object.values(rows).find((x) => x.row.id === one.id)?.row;
	const all = newestOf(one, refused);
	const [newest] = all;
	if (!row || !newest || isFrom(row, all)) return null;
	const isDecided = one.judged || one.letGo || one.unsure || one.loose;
	if (isDecided || r.turnedBack || saysTitle(texts, newest.title)) return null;
	return `${row.title} ${row.amount}, and its edit to ${newest.title} ${newest.amount} is lost without a word`;
}

/** In a round where nothing was lost: the newest title stays, and nobody's undo of what they alone touched is refused. */
function wrongEdits(
	r: Round,
	one: Saved,
	rows: Record<string, SealedRow>,
	refused: ReadonlySet<string>,
	/** Somebody deleted an account it is in, which touches it too. */
	isCut: boolean,
): string | null {
	const row = Object.values(rows).find((x) => x.row.id === one.id)?.row;
	const all = newestOf(one, refused);
	const [newest] = all;
	if (row && newest && !r.turnedBack && !one.unsure && !isFrom(row, all))
		return `${row.title} ${row.amount} instead of ${newest.title} ${newest.amount}`;
	const undone = one.undoneBy.flatMap((u) => [
		u.key,
		...(u.back ? [u.back] : []),
	]);
	// A category that is deleted takes itself out of all that is filed under it by the
	// time that is sent, and somebody may have filed this there since it was told.
	const isUnfiled = !!one.categoryId && !!row && !row.categoryId;
	if (
		one.touched.size === 1 &&
		!isCut &&
		!isUnfiled &&
		undone.some((key) => refused.has(key))
	)
		return "an undo of what one phone alone touched was refused";
	return null;
}

/** Nobody can read the head any more: each phone still shows what it has, and none vouches for it. */
async function headless(r: Round): Promise<string | null> {
	r.tally.headless = true;
	for (const [n, phone] of r.phones.entries()) {
		await phone.sync();
		// One that was not told of the damage has all it speaks of (vouch).
		const isTold = (await phone.issues()).some(
			({ id }) => id === headId(p, r.w.keys),
		);
		if (isTold && (await phone.store.period.receiptFor()))
			return `phone ${n} vouches for a vault without a head`;
		// Any figure will do: the account itself may be lost too.
		const held = phone.read("budget.held", { id: r.w.id.food });
		if ((await held.catch(() => null)) === null)
			return `phone ${n} shows nothing`;
	}
	return null;
}

/** The records of these rows were damaged: they, and what they are part of. */
const hurtIn = (r: Round) =>
	new Set([...r.hurt].flatMap((id) => rowsAbout(r, id)));
/**
 * An account it is in was deleted or is gone. Nor can an undo put back the leg of
 * an account that a restore took, or that was given up by the time it ran again.
 */
function isCutIn(r: Round, rows: Record<string, SealedRow>, one: Saved) {
	const isBack = one.undoneBy.some((u) => u.back);
	const hurt = hurtIn(r);
	return one.accounts.some(
		(id) =>
			!wrote(rows, id) ||
			one.isCut ||
			(isBack && hurt.has(id)) ||
			r.opened.some((x) => x.id === id && x.isDeleted),
	);
}

/**
 * An expense that has no leg in the account it was paid from, or one of another
 * amount (no edit of a round moves money), and nobody was asked about that account.
 * Where the leg itself was damaged nothing in the expense says that it had one.
 */
export function halfIn(
	r: Round,
	rows: Record<string, SealedRow>,
): string | null {
	const all = Object.values(rows).map(({ row }) => row);
	const hurt = new Set([...r.hurt].map((x) => r.past.rows.get(x)?.expenseId));
	for (const one of r.saved.values()) {
		const { id, kind, amount, accounts } = one;
		if (kind !== "expense" || accounts.length === 0 || !wrote(rows, id))
			continue;
		if (isCutIn(r, rows, one)) continue;
		if (hurt.has(id) || accounts.some((x) => r.asked.has(x))) continue;
		const legs = all.filter((row) => row.expenseId === id);
		const said = legs.map((leg) => Number(leg.amount)).join();
		if (said !== String(-Number(amount)))
			return `the expense ${id.slice(0, 4)} of ${amount} has legs of ${said || "nothing"}, and nobody was asked`;
	}
	return null;
}

/** A known limit, of an expense only. */
const HALF =
	"an expense whose leg nobody could read before a restore or a deletion";
function wrongWith(
	one: Saved,
	rows: Record<string, SealedRow>,
	issues: readonly Issue[],
	refused: ReadonlySet<string>,
	{
		isLegless,
		isCut,
	}: {
		/** A record of it was damaged; `halfIn` says when that is a reason. */
		isLegless: boolean;
		/** An account it is in was deleted or is gone, which takes its legs there along. */
		isCut: boolean;
	},
): string | null {
	const { id, key, kind, rate } = one;
	const there = wrote(rows, id);
	const legs = Object.values(rows).filter(
		({ table, row }) =>
			table === "AccountLeg" && (row.expenseId === id || row.transferId === id),
	).length;
	if (there > 1) return "stored twice";
	const isListed = refused.has(key) || issues.some((i) => namesRow(i, id));
	// Also of one that comes back without its leg.
	if (one.goneBy && there && !isListed && !one.unsure)
		return "its deletion was kept, and it is back without a word";
	if (there === 1 && legs === 0 && kind === "expense" && isLegless) return HALF;
	const whole = there * { transfer: 2, expense: 1, move: 0 }[kind];
	if (isCut ? legs > whole : legs !== whole)
		return `stored ${there} times with ${legs} legs`;
	const row = Object.values(rows).find((r) => r.row.id === id)?.row;
	if (row && rate && !one.wasRefused && row.exchangeRate !== rate)
		return `shown at ${rate}, stored at ${row.exchangeRate}`;
	// A transfer whose account is gone comes back in part, by a Keep elsewhere. And
	// one that was taken back has another leg, by which its write knows its own.
	const isBackAnew = one.undoneBy.some((u) => u.back);
	if (there && refused.has(key) && !isCut && !isBackAnew)
		return "stored, and listed as refused";
	if (one.letGo || one.unsure) return null;
	const deletes = one.undoneBy.filter(({ key }) => !refused.has(key));
	// It was taken back before it was ever stored, and that is refused as there is
	// nothing to take back: it is as they asked.
	const last = one.undoneBy.at(-1);
	if (!there && last && !last.back && refused.has(last.key)) return null;
	const isBack = ({ back }: Saved["undoneBy"][number]) =>
		back !== undefined && !refused.has(back);
	// One the person decided on is right either way after a restore.
	if (one.loose && one.judged) return null;
	if (deletes.every(isBack))
		return there || isListed ? null : "gone without a word";
	if (one.loose) return null;
	// Deleted on both phones and put back on one: whoever came last is right.
	if (deletes.some(isBack)) return null;
	// An undo that was stored and ran again is listed as refused when the account
	// of its leg is gone by then, and the row is there all the same.
	const isAgain = isCut && deletes.some(({ back }) => refused.has(back ?? ""));
	return there && !isListed && !one.kept && !isAgain
		? "undone, and back"
		: null;
}

/** What the budget counts of the money in cash before a round. */
const COUNTED = 300;
/** Enough income in cash that no spending caps the units it counts. */
async function countsIncome(w: World) {
	const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
	const account = w.rows.find((x) => x.row.id === w.id.cash) as WireRecord;
	const more = { balance: "101000", countedUnits: String(COUNTED) };
	await w.put({
		[recordId(p, w.keys, "AccountLeg", "income")]: {
			table: "AccountLeg",
			row: wholeRow("AccountLeg", {
				id: "income",
				userId: w.userId,
				accountId: w.id.cash,
				expenseId: w.id.lunch,
				currency: "ARS",
				amount: "100000",
				countedUnits: String(COUNTED),
				source: "INCOME",
				date: "2026-12-20T00:00:00.000Z",
			}).row as never,
		},
		[cash]: {
			table: "AssetAccount",
			row: { ...account.row, ...more },
		} as never,
	});
}

/** An account with two phones, and the model of what each may lose, before anything happened. */
export async function openRound(seed: number) {
	const d = dice(seed);
	const backend = await memoryBackend();
	backend.pageSize = d.pick([2, 4, 9, 50]);
	let keys: World["keys"];
	const seen = createSeen(() => keys);
	const { restore: putBack, damage: hurt } = backend;
	// Every way a record is damaged in a round may hit its nonce instead, which
	// names the sealing the head counts. Drawn apart: the rest of a round stays
	// what its number says.
	const nonces = dice(seed + 0x6e6f6e63);
	const share = Number(process.env.STORM_NONCE ?? 0.3);
	let took: () => void = () => {};
	backend.damage = async (id, how = {}) => {
		const isHit = nonces.chance(share) && !how.key;
		if (isHit) took();
		await hurt(id, { ...how, ...(isHit && { nonce: true as const }) });
	};
	backend.restore = async (wires) => {
		await putBack(wires);
		seen.restored(wires);
	};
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
	keys = w.keys;
	const log: string[] = [];
	const lineage = createLineage();
	const { covers } = lineage;
	lineage.covers = (id, had, now) =>
		covers(id, had, now) || seen.knew(id, had, now);
	const past: Past = { from: new Map(), rows: new Map() };
	/** What is written of every upload; the next period has another lineage. */
	const book = { w, past, log, lineage };
	const uploads = createHash("sha256");
	const store = backend.vault.writes;
	backend.vault.writes = async (batch) => {
		const answer = await store(batch);
		uploads.update(JSON.stringify(batch.writes));
		remember(book, batch.writes);
		seen.wrote(batch.writes);
		return answer;
	};
	const types = d.chance(0.5);
	const phones = await w.phones(2);
	// An iPhone keeps the name of its uploads outside of its backups.
	for (const phone of phones) {
		phone.outside.isKept = d.chance(0.5);
		await phone.restart();
	}
	if (!types) await countsIncome(w);
	const r: Round = {
		w,
		dice: d,
		phones,
		saved: new Map(),
		tally: {
			accused: [],
			refused: [],
			limits: [],
			vouched: 0,
			lost: 0,
			headless: false,
			print: "",
		},
		rots: d.chance(0.5),
		types,
		counts: !types,
		turnedBack: false,
		typings: [],
		keeps: [],
		moves: 0,
		blind: false,
		hurt: new Set(),
		asked: new Set(),
		never: new Set(),
		raised: false,
		past,
		lineage,
		watch: createWatch(w, lineage),
		seen,
		more: dice(seed + 0x6d6f7265),
		balances: createBalances(w),
		units: createUnits(),
		opened: [],
		categories: [],
		groups: [],
		envelopes: [],
		restores: 0,
		since: new Map(),
		calm: false,
		naps: 0,
		inside: 0,
		release: null,
		restored: false,
		cleared: new Set(),
		tasks: [],
		log,
	};
	took = () => {
		r.raised = true;
		note(r, null, "  its nonce");
	};
	return { r, uploads, book };
}

export async function stormRound(
	seed: number,
): Promise<Tally & { wrong: string | null; log: string[] }> {
	const { r, uploads } = await openRound(seed);
	const { phones } = r;
	for (const phone of phones) brew(r, phone);
	try {
		const kept = { backup: await backUp(r) };
		for (let n = 0; n < 30; n++) {
			await happen(r, kept);
			note(r, null, `${n}${r.release ? " held" : ""}`);
			await Promise.all(r.tasks.splice(0));
			await listen(r);
			for (const phone of phones) {
				await look(r, phone);
				await vouch(r, phone);
			}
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
		const wrong = await verdict(r);
		return { ...r.tally, print: uploads.digest("hex"), wrong, log: r.log };
	} catch (error) {
		return {
			...r.tally,
			print: uploads.digest("hex"),
			wrong: `threw ${(error as Error).stack}`,
			log: r.log,
		};
	}
}
