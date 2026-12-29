// The confirmed records: what this phone last accepted from the vault, by
// record id, with the marks that refuse a step back. Kept in the cache store,
// one entry per record, so a restart does not pull again.
import { canonicalJson, type KnownUploads } from "@retrospend/crypto";
import type { LeasedCache } from "./lease";
import { gapIn, standing, withGap } from "./mended";
import {
	isGivenUp,
	type Opened,
	type Payload,
	placeOf,
	sealOf,
	type WireRecordDto,
} from "./records";
import type { CacheStore, Issue, RecordProblem, UnreadableWhy } from "./types";

export interface Held {
	/** The version of `p`: the high-water mark. Nothing below it is accepted. 0 for a copy from before a restore, whose number says nothing. */
	v: number;
	/** The version the server has, which a write names as its base; 0 when it has none. */
	s: number;
	/** The newest content this phone accepted. */
	p: Payload | null;
	/**
	 * Of the head only: the name of the sealing the server gave as version `s`
	 * (records.ts, `sealOf`), also when nobody can open it. Never from anything
	 * this phone made: a commit names it, and has to mean the vault the server has.
	 */
	seal?: string;
	/** Version `s` is not one this phone took in, so nothing is written over it or built on `p`. */
	bad?: RecordProblem;
	/** Of an unreadable one. */
	why?: UnreadableWhy;
	/** The server's content of version `s` when `p` is not that: refused, or to be written over. */
	theirs?: Payload;
	/** The newest version of a bad one that the head counted, when that is not `s`. */
	counted?: number;
	/**
	 * What the next upload writes over version `s` (mend.ts): `p` as the newest
	 * good copy, a deletion that says nobody here had one, or `p` as a change of
	 * what the server has.
	 */
	fix?: "put_back" | "give_up" | "rewrite";
	/** A leg that somebody deleted, held until its entry is asked about (restore.ts). Its account went on without it. */
	part?: true;
	/** Of a deleted leg, while nobody here can read what became of its entry: the leg as this phone had it, to go back with the entry (mend.ts). */
	had?: { v: number; p: Payload };
}

export const sameContent = (a: Payload | null, b: Payload | null) =>
	canonicalJson(a) === canonicalJson(b);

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

/** `held` without what was said of the version the server had, its seal included. */
function bare(held: Held): Held {
	const { v, s, p, theirs, fix, part, had } = held;
	const own = fix === "rewrite" ? (theirs ?? p) : p;
	return { v, s, p: own, ...(part && { part }), ...(had && { had }) };
}

/** Kept from a vault this phone has left (`bind`): this one was not made from it, whatever the times say. */
export const isOfBefore = (held: Held | undefined) =>
	held?.v === 0 && held.s === 0 && !held.bad;

/** What a record from the feed does to what is held. A refused one never touches the content that is held. `head`: of the head record, with the seal the server gave. */
export function take(
	held: Held | undefined,
	version: number,
	opened: Opened,
	head?: { seal: string },
): Held {
	const kept: Held = {
		v: 0,
		p: null,
		...(held && bare(held)),
		s: version,
		...head,
	};
	if ("bad" in opened) {
		const isSame = held?.s === version && held.bad === opened.bad;
		const { fix, counted } = isSame ? held : {};
		return {
			...kept,
			...opened,
			...(fix && { fix }),
			...(counted !== undefined && { counted }),
		};
	}
	const { payload } = opened;
	if (held?.fix === "rewrite" && held.theirs && version >= held.v) {
		const closed = closedAgain(held, version, payload);
		if (closed) return { ...closed, ...head };
	}
	// Also of a deletion that was written again.
	const stillHad = kept.had && payload.deleted && { had: kept.had };
	if (version < kept.v) return { ...kept, bad: "older", theirs: payload };
	if (version > kept.v || !kept.p) {
		const isNewer =
			!head &&
			(standing(kept, version, payload) === "newer" ||
				isForgottenBy(payload, kept.p));
		return isNewer
			? {
					...kept,
					theirs: payload,
					counted: gapIn(payload)?.[1],
					fix: "put_back",
				}
			: { v: version, s: version, p: payload, ...head, ...stillHad };
	}
	return sameContent(kept.p, payload)
		? { v: version, s: version, p: kept.p, ...head, ...stillHad }
		: { ...kept, bad: "forked", theirs: payload };
}

/** This phone was about to close a gap, and somebody's change of the record still carries it. */
function closedAgain(
	{ p, theirs }: Held,
	version: number,
	payload: Payload,
): Held | null {
	const [before, now] = [gapIn(theirs), gapIn(payload)];
	if (!p || !before || String(before) !== String(now)) return null;
	if (String(gapIn(p)) === String(before)) return null;
	// Whoever wrote it did not know of the balance this phone asks for either.
	const asking = p.check === true ? { ...payload, check: true } : payload;
	return {
		v: version,
		s: version,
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
	head?: { version: number; payload: Payload };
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

	async function load(): Promise<void> {
		const fill = async <T>(map: Map<string, T>, prefix: string) => {
			map.clear();
			for (const [key, value] of await cache.entries(prefix))
				map.set(key.slice(prefix.length), JSON.parse(value) as T);
		};
		await fill(records, RECORD);
		await fill(problems, PROBLEM);
		const at = new Map<string, Feed>();
		await fill(at, FEED);
		feed = at.get("") ?? { complete: false };
	}

	const entry = (key: string, value: unknown): [string, string | null] => [
		key,
		value === null ? null : JSON.stringify(value),
	];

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
		await cache.commit([
			...[...changed].map(([id, held]) => entry(RECORD + id, held)),
			...issues.map(([id, issue]) => entry(PROBLEM + id, issue)),
			entry(FEED, next),
		]);
		for (const [id, held] of changed)
			held ? records.set(id, held) : records.delete(id);
		for (const [id, issue] of issues)
			issue ? problems.set(id, issue) : problems.delete(id);
		feed = next;
	}

	/** The next pull goes over the whole vault. */
	const startOver = (
		changed: ReadonlyMap<string, Held | null> = new Map(),
		found?: ReadonlyMap<string, RecordProblem | null>,
	) => commit(changed, found, { ...feed, fromStart: true });

	/**
	 * The records are of another vault: nothing of them, or of its marks, counts
	 * here. `kept`: rows that wait for the first pull of this one, by the ids they
	 * have here, as copies of no known age (holding.ts says which). That pull sets
	 * aside what the vault lacks of them. One step: a crash in between must not
	 * lose them.
	 */
	async function bind(
		vault: string,
		kept: ReadonlyMap<string, Payload>,
	): Promise<void> {
		const next = new Map<string, Held | null>();
		for (const id of records.keys()) next.set(id, null);
		for (const [id, p] of kept) next.set(id, { v: 0, s: 0, p });
		const feed: Feed =
			kept.size > 0
				? { vault, complete: true, fromStart: true }
				: { vault, complete: false };
		await cache.commit([
			...[...next].map(([id, held]) => entry(RECORD + id, held)),
			...[...problems.keys()].map((id) => entry(PROBLEM + id, null)),
			entry(FEED, feed),
		]);
		await load();
	}

	/** Pages of the feed over what is held; stores nothing. `seen`: every id the vault has, so what is held and not among them is not there. */
	function merge(
		wires: readonly WireRecordDto[],
		open: (wire: WireRecordDto) => Opened,
		seen: ReadonlySet<string> | null,
		head: HeadFacts,
	): Merged {
		const changed = new Map<string, Held | null>();
		const replaced = new Map<string, Payload>();
		const opened = wires.map((wire): [WireRecordDto, Opened] => [
			wire,
			open(wire),
		]);
		let given = feed.head;
		for (const [{ id, version }, content] of opened)
			if (id === head.id && "payload" in content)
				given = { version, payload: content.payload };
		for (const [wire, content] of opened) {
			const { id, version } = wire;
			const isHead = id === head.id;
			let before = changed.get(id) ?? records.get(id);
			if (!before && isHead && head.mark > 0)
				before = { v: head.mark, s: 0, p: null };
			const after = take(
				before,
				version,
				content,
				isHead ? { seal: sealOf(wire) } : undefined,
			);
			if (before?.p && after.p !== before.p) replaced.set(id, before.p);
			changed.set(id, after);
		}
		for (const [id, held] of seen ? records : []) {
			if (seen?.has(id)) continue;
			// One it never had a copy of, or never showed, is simply gone.
			const had = feed.complete && held.p;
			changed.set(id, had ? { ...bare(held), s: 0, bad: "missing" } : null);
		}
		return { changed, given, replaced, own: new Map() };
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
