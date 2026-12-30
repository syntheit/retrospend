// The confirmed records: what this phone last accepted from the vault, by
// record id, with the marks that refuse a step back. Kept in the cache store,
// one entry per record, so a restart does not pull again.
import {
	canonicalJson,
	type KnownUploads,
	type Primitives,
} from "@retrospend/crypto";
import type { LeasedCache } from "./lease";
import {
	gapIn,
	hasMissed,
	type Missed,
	mendedIn,
	missedIn,
	sameGap,
	standing,
	withGap,
} from "./mended";
import {
	aboutIn,
	isGivenUp,
	type Opened,
	type Payload,
	placeOf,
	sealOf,
	type WireRecordDto,
} from "./records";
import { copyOf, NO_SEALING, nameOfCopy, type Sealing } from "./sealing";
import type { CacheStore, Issue, RecordProblem, UnreadableWhy } from "./types";

export interface Held {
	/** The version of `p`: the high-water mark. Nothing below it is accepted. 0 for a copy from before a restore, whose number says nothing. */
	v: number;
	/** The version the server has, which a write names as its base; 0 when it has none. */
	s: number;
	/** The newest content this phone accepted. */
	p: Payload | null;
	/**
	 * What the server gave as version `s`, also when nobody can open it. Never from
	 * anything this phone made: the checksum counts it, a commit names the head's,
	 * and both have to mean the vault the server has.
	 */
	seal: Sealing;
	/** The sealing `p` is from when that is not version `s`: a copy the server's went another way from. Null while the two are one. */
	own: Sealing | null;
	/** Version `s` is not one this phone took in, so nothing is written over it or built on `p`. */
	bad?: RecordProblem;
	/** Of an unreadable one. */
	why?: UnreadableWhy;
	/** The server's content of version `s` when `p` is not that: refused, or to be written over. */
	theirs?: Payload;
	/** The newest version there was of a record that this phone's copy goes over, when that is not `s`: a damaged number is not the true one. */
	counted?: number;
	/**
	 * What the next upload writes over version `s` (mend.ts): `p` as the newest
	 * good copy, a deletion that says nobody here had one, or `p` as a change of
	 * what the server has.
	 */
	fix?: "put_back" | "give_up" | "rewrite";
	/** The person said so, where this phone thinks of the other ones by itself: it needs no proven vault (due.ts). Gone once it is written. */
	asked?: true;
	/** To be said with what is written next: the losses the person let go of, as pairs, and when (mend.ts, `sayDecided`). */
	told?: { at: string; seen: readonly string[] };
	/** A leg that somebody deleted, held until its entry is asked about (restore.ts). Its account went on without it. */
	part?: true;
	/** Of a deleted leg, while nobody here can read what became of its entry: the leg as this phone had it, to go back with the entry (mend.ts). */
	had?: {
		v: number;
		p: Payload;
		own: Sealing;
		/** The entry went back, and the leg is to follow until the person answered about its account (entry-legs.ts). */
		back?: true;
	};
	/**
	 * Of a record that was mended: the copies this phone had before this one, each
	 * by the name of its sealing and as a pair. A gap names a sealing, and a list a
	 * content: only who had it knows that the two are one (mend.ts, `closeGaps`).
	 */
	once?: readonly (readonly [name: string, pair: string])[];
}
/** Copies a phone remembers of a mended record: more than were ever damaged one after the other. */
const MOST_ONCE = 8;

/** Whether two versions say the same of the row. A later app's notes (`about`) are no change that anybody is asked about: another sealing is noticed by the checksum. */
export const sameContent = (a: Payload | null, b: Payload | null) =>
	canonicalJson(plain(a)) === canonicalJson(plain(b));
function plain(payload: Payload | null): Payload | null {
	if (payload?.about === undefined) return payload;
	const { about: _about, ...rest } = payload;
	return rest;
}
/** This phone's own words for a row, with the notes the server's version has. The very object unless those differ. */
function withNotesOf(mine: Payload | null, theirs: Payload): Payload | null {
	const [had, now] = [mine?.about, theirs.about];
	if (canonicalJson(had ?? null) === canonicalJson(now ?? null)) return mine;
	return mine && { ...plain(mine), ...aboutIn(theirs) };
}

/** Whether a write may replace what the server has. */
export const writable = (held: Held | undefined) => !held?.bad || !!held.fix;

/** The server has a version of it that this phone could not read. */
export const isUnread = (held: Held | undefined) =>
	(held?.bad === "altered" || held?.bad === "unreadable") && !held.theirs;

/**
 * Nobody here can say what the row is, or whether it is there: a version this
 * phone could not read, or a record that was given up, which another phone may
 * put back. Never to be taken for a row that is gone.
 */
export const isUnknown = (held: Held | undefined) =>
	isUnread(held) || isGivenUp(held?.p);

/** Nobody here can read it, and the person has not given it up: what it is may still be told. */
export const isOpenLoss = (held: Held | undefined) =>
	isUnread(held) && held?.fix !== "put_back" && held?.fix !== "give_up";

/** What the server has under version `s`, whatever this phone holds or is about to write; undefined when that could not be read. */
export const onServer = (held: Held | undefined) =>
	isUnread(held) ? undefined : (held?.theirs ?? held?.p ?? undefined);

/** The server's copy is not the one this phone holds: older, another one, or none. */
export const isApart = ({ bad, p }: Held) =>
	p !== null && (bad === "older" || bad === "forked" || bad === "missing");

/** This phone's copy is of the very version nobody can read, so nothing went on without it. Never of one from before a restore: its version is 0. */
const isExactCopy = ({ v, s, counted }: Held) => v > 0 && v === (counted ?? s);

/**
 * Nobody can say what this account held before its entries: that was asked
 * already, or the server's record of it waits and this phone goes on with its
 * own copy, while its entries came and went without it. Whoever writes the
 * account anew from that copy asks the person (`check`, mend.ts).
 */
export const isInDoubt = (held: Held): boolean => {
	const { bad, p } = held;
	if (p?.table !== "AssetAccount" || !p.row) return false;
	const isWaiting = !!bad && !(isUnread(held) && isExactCopy(held));
	return p.check === true || isWaiting;
};

/**
 * This phone's deletion over a record that was given up since, which knows of no
 * deletion. Nobody could be shown the row it is about, so it is not listed: it
 * goes back, and whoever still has the row writes that on top, which lists it.
 */
export const isForgottenBy = (
	theirs: Payload | null | undefined,
	mine: Payload | null,
): boolean => isGivenUp(theirs) && mine?.deleted === true && !isGivenUp(mine);

/** `held` without what was said of the version the server had. Whose sealing its content is of then, the caller has to say. */
function bare(held: Held): Omit<Held, "s" | "seal" | "own"> {
	const { v, p, theirs, fix, part, had, once, told } = held;
	const mine = fix === "rewrite" ? (theirs ?? p) : p;
	return {
		...{ v, p: mine },
		...(part && { part }),
		...(had && { had }),
		...(once && { once }),
		// Said with this phone's copy, when that is what goes back.
		...(told && { told }),
	};
}

/** Kept from a vault this phone has left (`bind`): this one was not made from it, whatever the times say. */
export const isOfBefore = (held: Held | undefined) =>
	held?.v === 0 && held.s === 0 && !held.bad;

/** What this phone had of a record until now, when the next version was mended. */
function onceAfter(
	p: Primitives,
	held: Held | undefined,
	payload: Payload,
): Pick<Held, "once"> {
	const copy = mendedIn(payload) && copyOf(p, held);
	const [pair] = copy?.seen ?? [];
	if (!copy?.name || !pair) return {};
	return {
		once: [[copy.name, pair] as const, ...(held?.once ?? [])].slice(
			0,
			MOST_ONCE,
		),
	};
}

/** What a record from the feed does to what is held. A refused one never touches the content that is held. `name`: of the sealing the server gave. */
export function take(
	p: Primitives,
	held: Held | undefined,
	version: number,
	opened: Opened,
	{ name, isHead }: { name: string; isHead: boolean },
): Held {
	const seal: Sealing = {
		name,
		seen: "bad" in opened || isHead ? [] : opened.seen,
	};
	const kept = { v: 0, p: null, ...(held && bare(held)), s: version, seal };
	/** What is held stays, and is not what the server has. Only then its print is asked for. */
	const mine = () => ({ ...kept, own: copyOf(p, held, { isHead }) });
	if ("bad" in opened) {
		const isSame = held?.s === version && held.bad === opened.bad;
		const { fix, counted, asked } = isSame ? held : {};
		const { isForeign, ...said } = { isForeign: undefined, ...opened };
		// Taken in before this phone knew the period: that is no copy of its own.
		if (isForeign && held && nameOfCopy(held) === name)
			return { ...kept, ...said, v: 0, p: null, own: null };
		return {
			...mine(),
			...said,
			...(fix && { fix }),
			...(asked && { asked }),
			...(counted !== undefined && { counted }),
		};
	}
	const { payload } = opened;
	// The same version once more, in a look at the whole vault: what is to be
	// written over it still is, the person's word on it among that.
	if (
		held?.fix === "rewrite" &&
		held.s === version &&
		held.theirs &&
		sameContent(held.theirs, payload)
	)
		return { ...held, seal, theirs: payload, p: withNotesOf(held.p, payload) };
	if (held?.fix === "rewrite" && held.theirs && version >= held.v) {
		const closed = closedAgain(held, version, payload);
		if (closed) return { ...closed, seal };
	}
	// Also of a deletion that was written again.
	const stillHad = kept.had && payload.deleted && { had: kept.had };
	const given = { v: version, s: version, seal, own: null, ...stillHad };
	if (version < kept.v) return { ...mine(), bad: "older", theirs: payload };
	if (version > kept.v || !kept.p) {
		const copy = { ...kept, name: held ? nameOfCopy(held) : "" };
		const isNewer =
			!isHead &&
			(standing(copy, version, payload) === "newer" ||
				isForgottenBy(payload, kept.p));
		return isNewer
			? {
					...mine(),
					theirs: payload,
					counted: countedFor(copy, missedIn(payload)),
					fix: "put_back",
				}
			: {
					...{ ...given, p: payload },
					...(!isHead && onceAfter(p, held, payload)),
				};
	}
	return sameContent(kept.p, payload)
		? {
				...{ ...given, p: withNotesOf(kept.p, payload) },
				...(kept.once && { once: kept.once }),
			}
		: { ...mine(), bad: "forked", theirs: payload };
}

/** The newest version there was, for a copy that goes over what missed it: its own when that is the one. */
function countedFor(
	copy: { v: number; name: string },
	missed: Missed | undefined,
): number | undefined {
	if (!missed) return undefined;
	return hasMissed(copy, missed) ? copy.v : Math.max(missed.upTo, copy.v + 1);
}

/** This phone was about to close a gap, and somebody's change of the record still carries it. */
function closedAgain(
	{ p, theirs }: Held,
	version: number,
	payload: Payload,
): Omit<Held, "seal"> | null {
	const [before, now] = [gapIn(theirs), gapIn(payload)];
	if (!p || !before || !sameGap(before, now)) return null;
	if (sameGap(gapIn(p), before)) return null;
	// Whoever wrote it did not know of the balance this phone asks for either.
	const asking = p.check === true ? { ...payload, check: true } : payload;
	return {
		v: version,
		s: version,
		own: null,
		p: withGap(asking, gapIn(p)),
		theirs: payload,
		fix: "rewrite",
	};
}

const RECORD = "record:";
/** Whether a cache holds anything of a vault, also what nobody can open. */
export const holdsRecords = async (
	cache: Pick<CacheStore, "entries">,
): Promise<boolean> => (await cache.entries(RECORD)).length > 0;
const PROBLEM = "problem:";
const FEED = "feed";

/**
 * The form of the entries. A cache of another one is taken for a cleared one:
 * all of it can be pulled again, and nothing in it says what a build before
 * did not keep.
 */
const FORM = 2;

export interface Feed {
	/** The head record's id of the vault the records are from: another key set has another one. */
	vault?: string;
	/** Where the last pull ended, and the next one starts; none before the first. */
	cursor?: string;
	/** The next pull goes over the whole vault. The cursor still tells whether the server was restored since. */
	fromStart?: true;
	/** Every record was pulled at least once: the rows can be shown. */
	complete: boolean;
	/** The whole vault was given, with a head this phone cannot read and has no copy of. */
	partial?: true;
	/** The uploads whose rows these are, or were before the person decided (counts.ts): what this phone can vouch for. */
	knows?: KnownUploads;
	/** Rows were taken in that no head this phone could read accounts for, so `knows` may lack an upload. */
	unsure?: true;
	/**
	 * The newest head the server gave that this phone opened, also one older than
	 * its mark: the only word on what the server has stored.
	 */
	head?: { version: number; payload: Payload; seal: string };
}

/** Pulled pages over the held records, before anything is stored. */
export interface Merged {
	/** The records it touches; null is gone. */
	changed: Map<string, Held | null>;
	/** The newest head opened so far. */
	given: Feed["head"];
	/** Records a newer version replaced, with what this phone had. */
	replaced: Map<string, Payload>;
	/** Copies this phone has of its own upload and never pulled: a newer version was there by then. */
	own: Map<string, Held>;
	/** Records of this pull with the label of another period. */
	foreign: Set<string>;
}

/** What taking in a page needs to know about the head record. */
interface HeadFacts {
	id: string;
	/** The highest version seen, which outlives the cache. */
	mark: number;
}

export type HeldRecords = Awaited<ReturnType<typeof openHeld>>;

export async function openHeld(cache: LeasedCache) {
	const records = new Map<string, Held>();
	const problems = new Map<string, Issue>();
	let feed: Feed = { complete: false };
	/** Keys of a cache of another form, which go with the next write. */
	let old: string[] = [];

	async function load(): Promise<void> {
		const fill = async <T>(map: Map<string, T>, prefix: string) => {
			map.clear();
			for (const [key, value] of await cache.entries(prefix))
				map.set(key.slice(prefix.length), JSON.parse(value) as T);
		};
		await fill(records, RECORD);
		await fill(problems, PROBLEM);
		const at = new Map<string, Feed & { form?: number }>();
		await fill(at, FEED);
		const { form, ...stored } = at.get("") ?? { complete: false };
		old = [];
		if (form === FORM) feed = stored;
		else {
			old = [
				...[...records.keys()].map((id) => RECORD + id),
				...[...problems.keys()].map((id) => PROBLEM + id),
			];
			records.clear();
			problems.clear();
			feed = { complete: false };
		}
	}

	const entry = (key: string, value: unknown): [string, string | null] => [
		key,
		value === null ? null : JSON.stringify(value),
	];
	/** Writes entries with the feed's position, all of one form, as one step. */
	async function write(
		entries: readonly [string, string | null][],
		next: Feed,
	): Promise<void> {
		await cache.commit([
			...old.map((key): [string, null] => [key, null]),
			...entries,
			entry(FEED, { ...next, form: FORM }),
		]);
		old = [];
	}

	/** Stores changed records, their problems and the feed's position as one step, then shows them. */
	async function commit(
		changed: ReadonlyMap<string, Held | null>,
		found: ReadonlyMap<string, RecordProblem | null> = new Map(),
		next: Feed = feed,
	): Promise<void> {
		const issues = [...found].map(([id, kind]): [string, Issue | null] => {
			const payload = (changed.get(id) ?? records.get(id))?.p;
			const place = payload && placeOf(payload);
			return [id, kind && { id, kind, ...place }];
		});
		await write(
			[
				...[...changed].map(([id, held]) => entry(RECORD + id, held)),
				...issues.map(([id, issue]) => entry(PROBLEM + id, issue)),
			],
			next,
		);
		for (const [id, held] of changed)
			held ? records.set(id, held) : records.delete(id);
		for (const [id, issue] of issues)
			issue ? problems.set(id, issue) : problems.delete(id);
		feed = next;
	}

	/** The next pull goes over the whole vault. `isUnsure`: rows were taken in that no head accounts for. */
	const startOver = (
		changed: ReadonlyMap<string, Held | null> = new Map(),
		found?: ReadonlyMap<string, RecordProblem | null>,
		isUnsure = false,
	) =>
		commit(changed, found, {
			...feed,
			fromStart: true,
			...(isUnsure && { unsure: true as const }),
		});

	/**
	 * The records are of another vault: nothing of them, or of its marks, counts
	 * here. `kept`: rows that wait for the first pull of this one, by the ids they
	 * have here, as copies of no known age (holding.ts says which). That pull sets
	 * aside what the vault lacks of them. One step: a crash in between must not
	 * lose them.
	 */
	async function bind(
		vault: string,
		kept: ReadonlyMap<string, { p: Payload; own: Sealing }>,
	): Promise<void> {
		const next = new Map<string, Held | null>();
		for (const id of records.keys()) next.set(id, null);
		for (const [id, one] of kept)
			next.set(id, { v: 0, s: 0, seal: NO_SEALING, ...one });
		const feed: Feed =
			kept.size > 0
				? { vault, complete: true, fromStart: true }
				: { vault, complete: false };
		await write(
			[
				...[...next].map(([id, held]) => entry(RECORD + id, held)),
				...[...problems.keys()].map((id) => entry(PROBLEM + id, null)),
			],
			feed,
		);
		await load();
	}

	/** Pages of the feed over what is held; stores nothing. `seen`: every id the vault has, so what is held and not among them is not there. */
	function merge(
		p: Primitives,
		wires: readonly WireRecordDto[],
		open: (wire: WireRecordDto) => Opened,
		seen: ReadonlySet<string> | null,
		head: HeadFacts,
	): Merged {
		const changed = new Map<string, Held | null>();
		const replaced = new Map<string, Payload>();
		const foreign = new Set<string>();
		const opened = wires.map((wire): [WireRecordDto, Opened] => [
			wire,
			open(wire),
		]);
		let given = feed.head;
		for (const [wire, content] of opened)
			if (wire.id === head.id && "payload" in content) {
				const { version } = wire;
				const { payload } = content;
				given = { version, payload, seal: sealOf(wire) };
			}
		for (const [wire, content] of opened) {
			const { id, version } = wire;
			const isHead = id === head.id;
			let before = changed.get(id) ?? records.get(id);
			if (!before && isHead && head.mark > 0)
				before = { v: head.mark, s: 0, seal: NO_SEALING, own: null, p: null };
			const name = sealOf(wire);
			if ("isForeign" in content) foreign.add(id);
			const after = take(p, before, version, content, { name, isHead });
			// The feed gives a record twice when it was written between two pages.
			if (before?.p && after.p !== before.p && !replaced.has(id))
				replaced.set(id, before.p);
			changed.set(id, after);
		}
		for (const [id, held] of seen ? records : []) {
			if (seen?.has(id)) continue;
			// One it never had a copy of, or never showed, is simply gone.
			const hasCopy = feed.complete && held.p;
			const isHead = id === head.id;
			const gone = () => ({
				...bare(held),
				s: 0,
				seal: NO_SEALING,
				own: copyOf(p, held, { isHead }),
				bad: "missing" as const,
			});
			changed.set(id, hasCopy ? gone() : null);
		}
		return { changed, given, replaced, own: new Map(), foreign };
	}

	await load();
	return {
		records: records as ReadonlyMap<string, Held>,
		problems: problems as ReadonlyMap<string, Issue>,
		feed: () => feed,
		load,
		commit,
		startOver,
		bind,
		merge,
	};
}
