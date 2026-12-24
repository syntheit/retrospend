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
	/** The server's version `s` is not one this phone could take in, so nothing is written over it. */
	bad?: RecordProblem;
	/** A bad version the person has set aside: not listed again, and may be written over. */
	aside?: number;
	/** The person asked to send this copy again. */
	send?: true;
}

export const sameContent = (a: Payload, b: Payload) =>
	canonicalJson(a) === canonicalJson(b);

/** Whether a write may replace what the server has. */
export const writable = (held: Held | undefined) =>
	!held?.bad || held.aside === held.s;

/**
 * What a record from the feed does to what is held. `problem` null clears an
 * earlier one. A refused record never touches the content that is held.
 */
export function take(
	held: Held | undefined,
	version: number,
	open: () => Opened,
): { held: Held; problem: RecordProblem | null } {
	const kept: Held = { v: 0, p: null, ...held, s: version };
	delete kept.bad;
	if (version < kept.v) return { held: kept, problem: "older" };
	const refuse = (bad: RecordProblem) => ({
		held: { ...kept, bad },
		problem: kept.aside === version ? null : bad,
	});
	const opened = open();
	if ("bad" in opened) return refuse(opened.bad);
	if (version > kept.v || !kept.p)
		return {
			held: { v: version, s: version, p: opened.payload },
			problem: null,
		};
	return sameContent(kept.p, opened.payload)
		? { held: { v: version, s: version, p: kept.p }, problem: null }
		: refuse("forked");
}

const RECORD = "record:";
const PROBLEM = "problem:";
const FEED = "feed";

export interface Feed {
	/** Where the next pull starts; none starts over. */
	cursor?: string;
	/** Every record was pulled at least once: the rows can be shown. */
	complete: boolean;
}

export type HeldRecords = Awaited<ReturnType<typeof openHeld>>;

export async function openHeld(cache: CacheStore) {
	const read = async <T>(prefix: string) =>
		new Map(
			(await cache.entries(prefix)).map(([key, value]) => [
				key.slice(prefix.length),
				JSON.parse(value) as T,
			]),
		);
	const records = await read<Held>(RECORD);
	const problems = await read<Issue>(PROBLEM);
	let feed: Feed = (await read<Feed>(FEED)).get("") ?? { complete: false };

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
		const entry = (key: string, value: unknown): [string, string | null] => [
			key,
			value === null ? null : JSON.stringify(value),
		];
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

	/**
	 * Takes in pages of the feed as one step. `seen`: every id the vault has, so
	 * what is held and not among them is missing. Answers the ids whose content
	 * is new.
	 */
	async function takeIn(
		wires: readonly WireRecordDto[],
		open: (wire: WireRecordDto) => Opened,
		next: Feed,
		seen: ReadonlySet<string> | null,
	): Promise<string[]> {
		const after = new Map<string, Held | null>();
		const found = new Map<string, RecordProblem | null>();
		for (const wire of wires) {
			const before = after.get(wire.id) ?? records.get(wire.id);
			const { held, problem } = take(before, wire.version, () => open(wire));
			after.set(wire.id, held);
			found.set(wire.id, problem);
		}
		for (const [id, { bad: _bad, ...held }] of seen ? records : []) {
			if (seen?.has(id)) continue;
			// A bad record this phone never had a copy of is simply gone.
			after.set(id, held.v ? { ...held, s: 0 } : null);
			found.set(id, held.v ? "missing" : null);
		}
		const changed = [...after]
			.filter(([id, held]) => held?.p !== records.get(id)?.p)
			.map(([id]) => id);
		await commit(after, found, next);
		return changed;
	}

	return {
		records: records as ReadonlyMap<string, Held>,
		problems: problems as ReadonlyMap<string, Issue>,
		feed: () => feed,
		commit,
		takeIn,
	};
}
