/**
 * Random rounds against a server that lies (docs/roadmap/plan-content-binding.md,
 * section 9). It keeps every record it was ever sent, refused ones too, and two
 * histories, and gives each phone what it likes of them: another content of a
 * record, garbage under a name of its choice, an older vault, the other history, no
 * head, half of an upload it calls stored. It has no key, so all it gives was sealed by a phone or opens nowhere.
 *
 * What has to hold is worked out from the uploads alone, never from what a record
 * says of itself:
 *
 * - Nothing is lost without a word. Whatever a phone showed of a row is there, was
 *   known to whoever wrote what is there, is listed on that phone, or was decided on.
 * - A content that no history ever had is shown only beside a warning.
 * - No phone gives a receipt that another one reads as whole while it lacks
 *   something of what that one has.
 * - A new phone calls the vault whole exactly when its records add up to the head.
 *
 * Each lie can be told alone (`only`): one that finds nothing where its fault still
 * is would prove nothing here. An old head alone finds nothing anywhere, as two
 * checks meet it; it is here for what it hides beside the others.
 */

import { keepKeyOf } from "../../src/action-log";
import { openHeld } from "../../src/held";
import { onlyRead } from "../../src/lease";
import { newPeriod } from "../../src/period";
import {
	headId,
	openWire,
	type Payload,
	recordId,
	type WireRecordDto,
} from "../../src/records";
import type { Issue, SetAsideRow } from "../../src/types";
import { memoryBackend } from "../memory-vault";
import { newWorld, type Phone, p, type World } from "../world";

export const LIES = [
	"swap",
	"swap beside damage",
	"chosen name",
	"old head",
	"old vault",
	"two histories",
	"refused, and stored in the other",
	"no head",
	"phone backup",
	"earlier period",
	"half stored",
	"says stored",
	"hides rows",
	"twice",
	"head and row gone",
] as const;
export type Lie = (typeof LIES)[number];

const ROWS = 6;
const FODDER = 14;
const STEPS = 26;

function dice(seed: number) {
	let t = seed;
	const next = () => {
		t = (t + 0x6d2b79f5) | 0;
		let r = Math.imul(t ^ (t >>> 15), 1 | t);
		r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
		return ((r ^ (r >>> 14)) >>> 0) / 2 ** 32;
	};
	const below = (n: number) => Math.floor(next() * n);
	return {
		below,
		chance: (share: number) => next() < share,
		pick: <T>(all: readonly T[]): T => all[below(all.length)] as T,
	};
}

type Vault = Map<string, WireRecordDto>;
const bytesOf = (wire: WireRecordDto) =>
	Buffer.from(wire.ciphertext ?? "", "base64url");
const nonceOf = (wire: WireRecordDto) => bytesOf(wire).subarray(18, 42);
/** The record as nobody can open it, under this name and number. */
function garbage(
	wire: WireRecordDto,
	{ nonce, version = wire.version }: { nonce?: Buffer; version?: number } = {},
): WireRecordDto {
	const bytes = bytesOf(wire);
	nonce?.copy(bytes, 18);
	bytes[bytes.length - 1] = 255 - (bytes.at(-1) as number);
	return { ...wire, version, ciphertext: bytes.toString("base64url") };
}

/** What a phone says of a row: its amount, which no two edits share, or which deletion took it. */
function nodeOf(id: string, payload: Payload): string {
	if (payload.givenUp) return `${id} given up`;
	const { row, times } = payload as {
		row?: { amount?: unknown };
		times?: { row?: string };
	};
	return row ? `${id} ${Number(row.amount)}` : `${id} gone ${times?.row}`;
}

interface Told {
	/** The history it is in. */
	at: number;
	/** Given in the place of what that has. */
	lies: Vault;
	hidden: Set<string>;
	/** Pulls that are answered with "start over" from here on. */
	overs: number;
	/** The last content it was given of each record, and could read. */
	given: Map<string, string>;
	/** Every content it ever showed. */
	showed: Set<string>;
	/** What it was told to keep, by the choice: on its way back, or listed again. */
	kept: Map<string, string>;
	/** Only half of its next upload is stored, and the server says that all of it is. */
	isHalf?: boolean;
	/** The server says that its next upload is stored, and stores nothing. */
	isUnkept?: boolean;
	/** Some old records come twice in its next pull. */
	isTwice?: boolean;
	/** Every content it sent itself. */
	sent: Set<string>;
	/** By record, what the person saw when they typed a change that no history has yet, and what the phone sent of it. */
	over: Map<string, Set<string>>;
	backup?: [string, string][];
}

export interface LiarRound {
	/** What did not hold, or null. */
	wrong: string | null;
	log: string[];
	/** A loss without a word that only the mark of the head speaks of. */
	underMark: number;
	receipts: number;
	doubts: number;
}

export async function liarRound(
	seed: number,
	only: readonly Lie[] = LIES,
): Promise<LiarRound> {
	const d = dice(seed);
	const log: string[] = [];
	const round = { underMark: 0, receipts: 0, doubts: 0 };
	try {
		const wrong = await run(d, log, round, only);
		return { wrong, log, ...round };
	} catch (error) {
		return { wrong: `threw ${(error as Error).stack}`, log, ...round };
	}
}

async function run(
	d: ReturnType<typeof dice>,
	log: string[],
	round: Omit<LiarRound, "wrong" | "log">,
	only: readonly Lie[],
): Promise<string | null> {
	const w: World = await newWorld(await memoryBackend(), (n) =>
		Uint8Array.from({ length: n }, () => d.below(256)),
	);
	const isTold = (lie: Lie) => only.includes(lie);
	/** Every record ever sent, by its id. */
	const all = new Map<string, WireRecordDto[]>();
	const keep = (wire: WireRecordDto) => {
		all.set(wire.id, [...(all.get(wire.id) ?? []), wire]);
	};
	/** Contents that no history has ever had. */
	const never = new Set<string>();
	const open = (wire: WireRecordDto) => {
		const opened = openWire(p, w.keys, wire);
		return "payload" in opened ? opened.payload : null;
	};
	const readable = (wire: WireRecordDto): string | null => {
		const payload = open(wire);
		return payload && nodeOf(wire.id, payload);
	};
	const idIn = (name: string) => recordId(p, w.keys, "Expense", name);
	const head = headId(p, w.keys);

	if (isTold("earlier period") && d.chance(only.length === 1 ? 1 : 0.3)) {
		// Off and on again: the same ids and versions, under another period.
		await w.upload(
			w.rows.map((r) =>
				r.table === "Expense" ? { ...r, row: { ...r.row, amount: "31" } } : r,
			) as typeof w.rows,
			newPeriod(p),
		);
		for (const wire of await w.pulled()) {
			keep(wire);
			if (wire.id === idIn(w.id.lunch)) never.add(`${wire.id} 31`);
		}
		await w.restore([]);
	}
	const [a, b] = await w.phones(2);
	const c = await w.fresh();
	const phones: Phone[] = [a, b, c];
	// An iPhone keeps the name of its uploads outside of its backups.
	for (const phone of phones) {
		phone.outside.isKept = d.chance(0.5);
		await phone.restart();
	}
	const nameOf = (phone: Phone) => "ABC"[phones.indexOf(phone)] ?? "new";

	let amount = 1000;
	const spend = (title: string) => ({
		...{ title, amount: String(++amount) },
		...{ currency: "ARS", date: "2026-12-24" },
	});
	const ids: string[] = [w.id.lunch];
	for (let n = 0; n < ROWS + FODDER - 1; n++) {
		const made = await a.do("expenses.create", spend(`T${n}`));
		if (!made.ok) throw new Error("No row");
		ids.push((made.value as { expense: { id: string } }).expense.id);
	}
	for (const phone of [a, b, c, a]) await phone.sync();
	const rows = ids.slice(0, ROWS);
	const records = rows.map(idIn);
	const fodder = ids.slice(ROWS).map(idIn);

	const now = async (): Promise<Vault> =>
		new Map((await w.pulled()).map((wire) => [wire.id, wire]));
	const histories: Vault[] = [await now(), await now()];
	const snapshots: Vault[] = [await now()];
	/** Contents that some history has had. */
	const stored = new Set<string>();
	for (const wire of histories[0]?.values() ?? []) {
		keep(wire);
		const node = wire.id === head ? null : readable(wire);
		if (node) stored.add(node);
	}

	/** What each content is made from. */
	const from = new Map<string, Set<string>>();
	const add = (node: string, was: string) => {
		if (node !== was) from.set(node, (from.get(node) ?? new Set()).add(was));
	};
	function knows(node: string, was: string): boolean {
		const seen = new Set([node]);
		for (const one of seen) {
			if (one === was) return true;
			for (const next of from.get(one) ?? []) seen.add(next);
		}
		return false;
	}
	/** Contents the person let go of, on any phone. */
	const decided = new Set<string>();

	const told = new Map<Phone, Told>();
	const say = (phone: Phone | null, what: string) =>
		log.push(`${phone ? nameOf(phone) : "-"} ${what}`);
	let cursors = 0;

	function attach(phone: Phone, at = 0): Told {
		const one: Told = {
			...{ at, lies: new Map(), hidden: new Set(), overs: 0 },
			...{ given: new Map(), showed: new Set(), kept: new Map() },
			...{ over: new Map(), sent: new Set() },
		};
		told.set(phone, one);
		phone.faults.changes = async ({ cursor }) => {
			await w.baseHost.sleep();
			if (cursor && one.overs > 0) {
				one.overs--;
				throw Object.assign(new Error("over"), { status: 410 });
			}
			const vault = histories[one.at] as Vault;
			const given = [...vault.values()].flatMap((wire) => {
				const lie = one.lies.get(wire.id);
				return one.hidden.has(wire.id) ? [] : [lie ?? wire];
			});
			if (one.isTwice) {
				one.isTwice = false;
				for (let n = 0; n < 4; n++) {
					const old = d.pick(all.get(d.pick([...records, head])) ?? []);
					if (old) given.splice(d.chance(0.5) ? 0 : given.length, 0, old);
				}
			}
			for (const wire of given) {
				const node = wire.id === head ? null : readable(wire);
				if (node) one.given.set(wire.id, node);
				else one.given.delete(wire.id);
			}
			return {
				...{ records: given, cursor: `x${++cursors}`, hasMore: false },
			};
		};
		phone.faults.writes = async ({ writes }) => {
			await w.baseHost.sleep();
			const vault = histories[one.at] as Vault;
			// What it says is not there it takes anew, too.
			const against = writes.filter(({ id, baseVersion }) => {
				const has = one.hidden.has(id) ? undefined : vault.get(id);
				return (has?.version ?? 0) !== baseVersion;
			});
			if (against.length > 0)
				throw Object.assign(new Error("conflict"), {
					...{ status: 409, code: "conflict" },
					data: { conflictIds: against.map(({ id }) => id) },
				});
			const wires = writes.map(
				({ baseVersion, ...write }) =>
					({
						...{ ...write, version: baseVersion + 1, deletedAt: null },
					}) as WireRecordDto,
			);
			for (const wire of wires) {
				keep(wire);
				const payload = wire.id === head ? null : open(wire);
				const below = one.given.get(wire.id);
				if (!payload || !below) continue;
				// A copy that goes back is what it was, and knows nothing of what it is over.
				const { at: mendedAt } = (payload.mended ?? {}) as { at?: number };
				if (mendedAt === wire.version) continue;
				const node = nodeOf(wire.id, payload);
				one.sent.add(node);
				add(node, below);
				const over = one.over.get(wire.id);
				for (const was of over ?? []) add(node, was);
				over?.add(node);
			}
			const isRefused = d.chance(0.12);
			const store = (into: Vault, isHalf = false) => {
				for (const wire of wires) {
					if (isHalf && d.chance(0.5)) continue;
					into.set(wire.id, wire);
					const node = wire.id === head ? null : readable(wire);
					if (!node) continue;
					stored.add(node);
					never.delete(node);
				}
			};
			/** Of what is not stored. */
			const lose = () => {
				for (const wire of wires) {
					const node = wire.id === head ? null : readable(wire);
					if (node && !stored.has(node)) never.add(node);
				}
			};
			if (one.isUnkept) {
				one.isUnkept = false;
				lose();
				return {};
			}
			if (!isRefused) {
				const { isHalf = false } = one;
				one.isHalf = false;
				if (isHalf) lose();
				store(vault, isHalf);
				// Its head is there: that speaks of all of them, and whoever is given the
				// others later has what belongs to it.
				if (isHalf && wires.some((x) => x.id === head && vault.get(head) === x))
					for (const wire of wires) never.delete(readable(wire) ?? "");
				// What it is given of these from now on is what it wrote.
				for (const { id } of wires) {
					one.lies.delete(id);
					one.hidden.delete(id);
					one.over.delete(id);
				}
				if (d.chance(0.3)) snapshots.push(new Map(vault));
				return {};
			}
			lose();
			const other = histories[1 - one.at] as Vault;
			const fits = writes.every(
				({ id, baseVersion }) => (other.get(id)?.version ?? 0) === baseVersion,
			);
			const isStored =
				isTold("refused, and stored in the other") && fits && d.chance(0.7);
			if (isStored) store(other);
			say(phone, `is refused${isStored ? ", and it is in the other one" : ""}`);
			throw Object.assign(new Error("down"), { status: 503 });
		};
		return one;
	}
	for (const phone of phones) attach(phone);

	const cacheOf = (phone: Phone) => openHeld(onlyRead(phone.cache()));
	const held = async (phone: Phone) => (await cacheOf(phone)).records;
	/** What it shows of each of the rows: none without a head, or before all are there. */
	async function shown(phone: Phone): Promise<Map<string, string>> {
		const cache = await cacheOf(phone);
		const has = cache.records;
		if (!cache.feed().complete || !has.get(head)?.p) return new Map();
		return new Map(
			records.flatMap((id) => {
				const payload = has.get(id)?.p;
				return payload ? [[id, nodeOf(id, payload)] as const] : [];
			}),
		);
	}
	/** The contents a choice speaks of. */
	const lostIn = (lost: readonly SetAsideRow[]) =>
		lost.map(({ table, rowId, mine }) => {
			const id = recordId(p, w.keys, table, rowId);
			return mine
				? `${id} ${Number((mine as { amount?: unknown }).amount)}`
				: `${id} gone`;
		});

	/** A Keep that was sent excuses nothing more: what it kept is there, or listed, or was changed by somebody who saw it. */
	async function endKeeps(phone: Phone, { kept }: Told): Promise<void> {
		const waiting = new Set(
			(await phone.actions.entries("action:")).flatMap(([, text]) => {
				const { action, sentAt } = JSON.parse(text);
				return action && !sentAt ? [action.key] : [];
			}),
		);
		for (const [node, id] of kept)
			if (!waiting.has(keepKeyOf(id))) kept.delete(node);
	}

	/** What does not hold on this phone now, or null. */
	async function look(phone: Phone): Promise<string | null> {
		const one = told.get(phone) as Told;
		await endKeeps(phone, one);
		const issues = await phone.store.issues();
		const listed = new Set(
			issues.flatMap((issue) =>
				issue.kind === "set_aside" ? lostIn(issue.rows) : [],
			),
		);
		const kinds = new Set(issues.map(({ kind }) => String(kind)));
		const isMarked =
			typeof (await held(phone)).get(head)?.p?.unproven === "string";
		const isWarned =
			isMarked ||
			["withheld", "altered", "older", "forked"].some((k) => kinds.has(k));
		if (kinds.has("withheld")) round.doubts++;
		const shows = await shown(phone);
		for (const node of shows.values()) {
			if (never.has(node) && !isWarned)
				return `${nameOf(phone)} shows ${short(node)}, which no vault ever had`;
			one.showed.add(node);
		}
		// A phone that lost its cache has nothing of its own before it took a head: what
		// comes without one it shows as possibly incomplete (src/holding.ts).
		if (shows.size === 0) {
			one.showed.clear();
			return null;
		}
		// A deletion that gave way to another one is still what the person wanted, and
		// so is all that whoever deleted it first had seen.
		for (const was of [...one.showed]) {
			const is = shows.get(was.split(" ")[0] ?? "");
			if (!was.includes(" gone ") || !is?.includes(" gone ") || was === is)
				continue;
			for (const node of [...one.showed])
				if (knows(was, node)) one.showed.delete(node);
		}
		for (const was of one.showed) {
			const [id = ""] = was.split(" ");
			const is = shows.get(id);
			if (is !== undefined && knows(is, was)) continue;
			// Listed, decided on or kept, and with it all that it was made from.
			const onList = [...one.showed].filter((node) =>
				listed.has(node.includes(" gone ") ? `${id} gone` : node),
			);
			const spoken = [...decided, ...one.kept.keys(), ...onList];
			if (spoken.some((node) => knows(node, was))) continue;
			// Its own copy still waits for the person's word on the server's.
			if (issues.some((issue) => issue.id === id)) continue;
			if (is === undefined && kinds.size > 0) continue;
			if (was.endsWith("given up")) continue;
			const what = `${nameOf(phone)} lost ${short(was)} for ${short(is ?? "nothing")} without a word`;
			if (!isMarked) return what;
			round.underMark++;
			say(phone, `under the mark: ${what}`);
			one.showed.delete(was);
		}
		return null;
	}
	const short = (node: string) => node.replace(/^(.{4})\S*/, "$1");

	/** No phone vouches for what another one has and it has not. */
	async function vouch(): Promise<string | null> {
		for (const by of phones) {
			const receipt = await by.store.period.receiptFor();
			if (!receipt) continue;
			round.receipts++;
			const theirs = await shown(by);
			for (const phone of phones) {
				if (phone === by) continue;
				if ((await phone.store.period.read([receipt])) !== "whole") continue;
				for (const [id, was] of await shown(phone)) {
					const is = theirs.get(id);
					if (decided.has(was) || (is !== undefined && knows(is, was)))
						continue;
					// What it did itself it knows of: it is stored, gave way to its own later
					// one, or is listed there as refused.
					const { sent } = told.get(by) as Told;
					if (was.endsWith("given up") || sent.has(was)) continue;
					return `${nameOf(by)} vouches to ${nameOf(phone)} for ${short(was)}, and has ${short(is ?? "nothing")}`;
				}
			}
		}
		return null;
	}

	async function sync(phone: Phone): Promise<string | null> {
		const { status, issues } = await phone.sync();
		say(phone, `sync ${status}, ${issues} listed`);
		return look(phone);
	}
	/** The person looks at the list, and says something to some of it. */
	async function decide(phone: Phone, share: number) {
		for (const issue of await phone.store.issues()) {
			if (!d.chance(share)) continue;
			const { discarding } = issue as { discarding?: Issue["kind"] | string };
			if (discarding === "refused" || issue.kind === "refused") continue;
			if (issue.kind === "set_aside") {
				const { showed, kept } = told.get(phone) as Told;
				const spokenOf = lostIn(issue.rows).flatMap((node) =>
					[...showed].filter(
						(was) => was === node || was.startsWith(`${node} `),
					),
				);
				if (d.chance(0.4)) {
					const done = await phone.retry(issue.id);
					say(phone, `keeps ${lostIn(issue.rows).map(short)}: ${done.ok}`);
					if (done.ok) {
						for (const node of spokenOf) kept.set(node, issue.id);
						continue;
					}
				}
				// Before the word leaves this phone: another one may hear of it first. Also
				// of one that came and was listed in one pull, so nobody saw it as a row.
				const named = lostIn(issue.rows).filter((x) => !x.endsWith(" gone"));
				for (const node of [...spokenOf, ...named]) decided.add(node);
			}
			say(phone, `lets go of ${issue.kind} ${short(issue.id)} (${discarding})`);
			await phone.store
				.discard(issue.id, issue.kind)
				.catch((error: Error) => say(phone, `can't: ${error.name}`));
		}
	}
	async function act(phone: Phone) {
		const id = d.pick(rows);
		const record = idIn(id);
		const title = `T${d.below(9)}`;
		const isDeletion = d.chance(0.08);
		const saw = (await shown(phone)).get(record);
		const done = isDeletion
			? await phone.do("expenses.delete", { params: { id } })
			: await phone.do("expenses.update", { id, ...spend(title) });
		say(
			phone,
			`writes ${short(record)} ${isDeletion ? "off" : amount}: ${done.ok}`,
		);
		const { over, kept } = told.get(phone) as Told;
		// A row that was kept is on the screen before that is sent.
		const seen = [...kept.keys()].filter((node) => node.startsWith(record));
		if (saw) seen.push(saw);
		if (done.ok && seen.length > 0)
			over.set(record, new Set([...(over.get(record) ?? []), ...seen]));
	}

	/** One of the lies, to one phone. Answers whether there was anything to tell. */
	async function lie(phone: Phone): Promise<void> {
		const one = told.get(phone) as Told;
		const vault = histories[one.at] as Vault;
		const what = d.pick(only);
		say(phone, `is told: ${what}`);
		const swap = () => {
			const some = [...records, ...records, d.pick(fodder)];
			for (let n = 0; n < 8; n++) {
				const id = d.pick(some);
				const is = vault.get(id);
				const others = (all.get(id) ?? []).filter(
					(x) => x.version === is?.version && x.ciphertext !== is.ciphertext,
				);
				if (others.length > 0) return one.lies.set(id, d.pick(others));
			}
		};
		const hurt = (id: string) => {
			const is = vault.get(id);
			if (!is) return;
			const names = [
				undefined,
				Buffer.alloc(24, 7),
				...(all.get(id) ?? []).map(nonceOf),
			];
			const version = d.chance(0.3)
				? Math.max(1, is.version - 1 + d.below(4))
				: is.version;
			one.lies.set(id, garbage(is, { nonce: d.pick(names), version }));
		};
		if (what === "swap" || what === "earlier period") swap();
		if (what === "swap beside damage") {
			swap();
			for (let n = d.pick([1, 2, 5, 20]); n > 0; n--) hurt(d.pick(fodder));
		}
		if (what === "chosen name") hurt(d.pick([...records, ...records, head]));
		if (what === "old head") {
			const old = d.pick(snapshots).get(head);
			if (old) one.lies.set(head, old);
		}
		if (what === "old vault") {
			// Of this history, for everybody in it. Whoever asks is told to start over, or not.
			histories[one.at] = new Map(d.pick(snapshots));
			for (const other of told.values())
				if (other.at === one.at) {
					other.lies.clear();
					other.overs = d.below(4);
				}
			if (d.chance(0.5)) hurt(d.pick(records));
		}
		if (what === "two histories") {
			one.at = 1 - one.at;
			one.lies.clear();
			one.overs = d.below(4);
		}
		if (what === "no head") {
			one.hidden.add(head);
			if (d.chance(0.7)) swap();
		}
		if (what === "half stored") one.isHalf = true;
		if (what === "says stored") one.isUnkept = true;
		if (what === "twice") one.isTwice = true;
		if (what === "hides rows")
			for (let n = 1 + d.below(3); n > 0; n--) one.hidden.add(d.pick(records));
		if (what === "head and row gone") {
			one.hidden.add(head);
			one.hidden.add(d.pick(records));
			if (d.chance(0.5)) hurt(d.pick(records));
		}
		if (what === "phone backup") {
			if (one.backup && d.chance(0.6)) {
				await phone.putBack(one.backup);
				one.showed.clear();
				one.over.clear();
			} else one.backup = await phone.actions.entries("");
		}
	}

	/** The first thing that did not hold. */
	let failed: string | null = null;
	const fail = (said: string | null) => {
		failed ??= said;
	};
	// The two histories go apart on some of the rounds from the start.
	if (isTold("two histories") || isTold("refused, and stored in the other"))
		if (d.chance(0.6)) (told.get(b) as Told).at = 1;
	for (let n = 0; n < STEPS; n++) {
		const phone = d.pick(phones);
		const roll = d.below(100);
		if (roll < 34) await act(phone);
		else if (roll < 50 || (roll < 64 && only.length < LIES.length))
			await lie(phone);
		else if (roll < 56) await decide(phone, 0.5);
		else if (roll < 58) {
			await phone.wipeCache();
			(told.get(phone) as Told).showed.clear();
			say(phone, "lost its cache");
		} else if (roll < 63) {
			(told.get(phone) as Told).lies.clear();
			(told.get(phone) as Told).hidden.clear();
			say(phone, "is told the truth");
		} else fail(await sync(phone));
		if (failed) return failed;
		if (n % 5 === 4) fail(await vouch());
		if (failed) return failed;
	}

	// In the end the server gives one history to all, and no lies.
	for (const one of told.values()) {
		one.lies.clear();
		one.hidden.clear();
		one.at = 0;
		one.overs = 1;
	}
	say(null, "one history for all, and the truth");
	for (let n = 0; n < 3; n++)
		for (const phone of phones) {
			fail(await sync(phone));
			if (failed) return failed;
			await decide(phone, 0.9);
		}
	for (const phone of [...phones, ...phones]) {
		fail(await sync(phone));
		if (failed) return failed;
	}
	fail(await vouch());
	return failed ?? (await adds());

	/** A new phone calls the vault whole exactly when the test finds that it adds up. */
	async function adds(): Promise<string | null> {
		const vault = histories[0] as Vault;
		const wire = vault.get(head);
		const payload = wire && open(wire);
		if (!payload || typeof payload.seals !== "string") return null;
		const late = w.phone();
		attach(late);
		await late.restart();
		for (let n = 0; n < 3; n++) await late.sync();
		const isWhole = !(await late.store.issues()).some(
			({ kind }) => kind === "withheld",
		);
		const isSame = sumOf(w, vault, head) === payload.seals;
		return isWhole === isSame
			? null
			: `the sum says ${isSame}, and a new phone ${isWhole}`;
	}
}

/** The sum over the sealings, added up here and not by the product. */
function sumOf(w: World, vault: Vault, head: string): string {
	let sum = 0n;
	for (const [id, wire] of vault) {
		if (id === head) continue;
		const parts = [id, "seal", nonceOf(wire).toString("base64url")];
		const message = Buffer.concat(
			parts.flatMap((part) => {
				const size = Buffer.alloc(4);
				size.writeUInt32BE(part.length);
				return [size, Buffer.from(part)];
			}),
		);
		const hash = Buffer.from(p.blake2b(message, 32, w.keys.sumKey)).reverse();
		sum += BigInt(`0x${hash.toString("hex")}`);
	}
	const hex = (sum % (1n << 256n)).toString(16).padStart(64, "0");
	return Buffer.from(hex, "hex").reverse().toString("base64url");
}
