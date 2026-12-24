// The confirmed records: what this phone last accepted from the vault, by
// record id, with the marks that refuse a step back. Kept in the cache store,
// one entry per record, so a restart does not pull again.
import { canonicalJson } from "@retrospend/crypto";
import {
	type Opened,
	type Payload,
	placeOf,
	type WireRecordDto,
} from "./records";
import type { CacheStore, Issue, RecordProblem } from "./types";

export interface Held {
	/** The version of `p`: the high-water mark. Nothing below it is accepted. */
	v: number;
	/** The version the server has, which a write names as its base; 0 when it has none. */
	s: number;
	/** The newest content this phone accepted. */
	p: Payload | null;
	/** Version `s` is not one this phone took in, so nothing is written over it or built on `p`. */
	bad?: RecordProblem;
	/** The content of a refused version `s`, when it opened. */
	theirs?: Payload;
	/** A bad version the person has set aside: not listed again, and may be written over. */
	aside?: number;
}

export const sameContent = (a: Payload, b: Payload) =>
	canonicalJson(a) === canonicalJson(b);

/** Whether a write may replace what the server has. */
export const writable = (held: Held | undefined) =>
	!held?.bad || held.aside === held.s;

/** The server's copy is not the one this phone holds: older, another one, or none. */
export const isApart = ({ bad, p }: Held) =>
	p !== null && (bad === "older" || bad === "forked" || bad === "missing");

/** What a record from the feed does to what is held. A refused one never touches the content that is held. */
export function take(
	held: Held | undefined,
	version: number,
	opened: Opened,
): Held {
	const kept: Held = { v: 0, p: null, ...held, s: version };
	delete kept.bad;
	delete kept.theirs;
	if ("bad" in opened) return { ...kept, bad: opened.bad };
	const { payload } = opened;
	if (version < kept.v) return { ...kept, bad: "older", theirs: payload };
	if (version > kept.v || !kept.p)
		return { v: version, s: version, p: payload };
	return sameContent(kept.p, payload)
		? { v: version, s: version, p: kept.p }
		: { ...kept, bad: "forked", theirs: payload };
}

const RECORD = "record:";
const PROBLEM = "problem:";
const FEED = "feed";

export interface Feed {
	/** The head record's id of the vault the records are from: another key set has another one. */
	vault?: string;
	/** Where the next pull starts; none starts over. */
	cursor?: string;
	/** Every record was pulled at least once: the rows can be shown. */
	complete: boolean;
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
}

/** What taking in a page needs to know about the head record. */
export interface HeadFacts {
	id: string;
	/** The highest version seen, which outlives the cache. */
	mark: number;
	/** What the upload of this phone that a head names wrote. */
	wroteBy(
		head: Payload,
	): Record<string, { version: number; print: string }> | undefined;
	print(payload: Payload): string;
}

export type HeldRecords = Awaited<ReturnType<typeof openHeld>>;

export async function openHeld(cache: CacheStore) {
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
	) => commit(changed, found, { ...feed, cursor: undefined });

	/** The records are of another key set's vault: nothing of them, or of its marks, counts here. */
	async function bind(vault: string): Promise<void> {
		await cache.commit([
			...[...records.keys()].map((id) => entry(RECORD + id, null)),
			...[...problems.keys()].map((id) => entry(PROBLEM + id, null)),
			entry(FEED, { vault, complete: false }),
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
		const wrote = (given && head.wroteBy(given.payload)) ?? {};
		for (const [{ id, version }, content] of opened) {
			let before = changed.get(id) ?? records.get(id);
			if (!before && id === head.id && head.mark > 0)
				before = { v: head.mark, s: 0, p: null };
			let after = take(before, version, content);
			// The head says this phone wrote that version, and it wrote another one.
			const mine = wrote[id];
			if (
				"payload" in content &&
				mine?.version === version &&
				mine.print !== head.print(content.payload)
			)
				after = {
					v: before?.v ?? 0,
					p: before?.p ?? null,
					s: version,
					bad: "altered",
				};
			else if (before?.p && after.p !== before.p) replaced.set(id, before.p);
			changed.set(id, after);
		}
		for (const [id, { bad: _bad, theirs: _theirs, ...held }] of seen
			? records
			: []) {
			if (seen?.has(id)) continue;
			// One it never had a copy of, or never showed, is simply gone.
			const had = feed.complete && held.p;
			changed.set(id, had ? { ...held, s: 0, bad: "missing" } : null);
		}
		return { changed, given, replaced };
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
