/**
 * Keeps the link of a shared write until the phone has the row it is about.
 *
 * A write is noted durably before it leaves, with everything needed to ask
 * about it again, so an app that dies after the server answered finishes it the
 * next time. Nothing here guesses what became of a write: it was answered, or
 * the server is asked for the answer it stored under the write's key, which
 * runs nothing (`replayOnly`). When the server no longer knows, the link is
 * listed for the person.
 */
import { IDEMPOTENCY_TTL_MS } from "@retrospend/api-contract/common";
import type { ProblemCode } from "@retrospend/api-contract/errors";
import { sha256Hex } from "@retrospend/domain/sha256";
import {
	type Fields,
	LINK_FIELD,
	linkOf,
	type ReadLinks,
	rowOf,
	type SetLinks,
	text,
	withoutLink,
} from "./links";
import type { PersonalStore, Refusal } from "./types";

/**
 * - `sent`: the server may have it or not.
 * - `taken`: the server has it; the link waits for the row.
 * - `done`: the link stands, or a later write of the row took its place. Kept
 *   while the server would replay the write, so a retry changes nothing.
 */
type State = "sent" | "taken" | "done";
interface Note {
	route: string;
	/** What was sent, to ask about it word for word. */
	sent: Fields;
	link: SetLinks;
	/** The category the write replaced, read once, before it was first sent: what its undo puts back. */
	before?: string | null;
	state: State;
	/** When it was sent, the first time and the last. */
	first: number;
	last: number;
}
/** What an undo token puts back. */
interface UndoNote {
	link: SetLinks;
	expires: number;
}

const LINK = "link:";
const UNDO = "undo-link:";
const undoKey = (token: string) => UNDO + sha256Hex(token);
/** How long a request may still be on its way: until then "not received" is not the last word. */
export const MAY_ARRIVE_MS = 10 * 60 * 1000;

/** What the router asks to have done around one shared write. */
export interface LinkedWrite {
	/** What goes to the server. */
	sent: Fields;
	/** Notes the write; before the request. */
	prepare(): Promise<void>;
	/** The server took it. */
	taken(told: Fields): Promise<void>;
	/** The server answered with this refusal. */
	refused(status: number): Promise<void>;
	/** No answer: the note waits until the server is asked. */
	unknown(): void;
}

/** What the server says of a write it is asked about: its answer (null when it kept none), or why there is none. */
export type Said = { told: Fields | null } | { code: ProblemCode };

export interface LinkParts {
	notes: PersonalStore["notes"];
	/** Writes on their way, of every client of this store: their notes are theirs to settle. */
	inFlight: Set<string>;
	/** Asks the server about a write without running it. Rejects when nothing is known. */
	replay(route: string, sent: Fields, key: string): Promise<Said>;
	/** Runs an action of the phone's own. */
	act(key: string, link: SetLinks): Promise<Refusal | null>;
	/** Lists a link for the person, who can store it or let it go. */
	report(key: string, link: SetLinks, error: Refusal): Promise<void>;
	readLinks: ReadLinks;
	/** The category a shared expense is filed under, when nobody here can read it. */
	unreadCategoryOf(id: string): Promise<string | null>;
	now(): number;
}

const EXPIRED: Refusal = { code: "answer_expired", status: 409 };
type Entry = [key: string, note: Note];

/** The notes themselves, oldest write first. */
function noteStore({ notes, now }: LinkParts) {
	const all = async (): Promise<Entry[]> =>
		(await notes.all())
			.filter(([name]) => name.startsWith(LINK))
			.map(([name, value]): Entry => [name.slice(LINK.length), value as Note])
			.sort(([, a], [, b]) => a.last - b.last);
	const get = async (key: string) =>
		(await all()).find(([other]) => other === key)?.[1];
	const put = (key: string, note: Note) => notes.set(LINK + key, note);
	const undoOf = async (token: unknown) =>
		(await notes.all()).find(
			([name]) => name === undoKey(String(token)),
		)?.[1] as UndoNote | undefined;
	return {
		all,
		get,
		put,
		drop: (key: string) => notes.delete(LINK + key),
		undoOf,
		async rememberUndo(token: unknown, link: SetLinks): Promise<void> {
			const value = text(token);
			if (!value) return;
			await notes.set(undoKey(value), {
				link,
				expires: now() + IDEMPOTENCY_TTL_MS,
			} satisfies UndoNote);
		},
		/** Forgets what no retry and no undo can ask for any more. */
		async prune(): Promise<void> {
			for (const [name, value] of await notes.all()) {
				const old = name.startsWith(UNDO)
					? (value as UndoNote).expires < now()
					: name.startsWith(LINK) &&
						(value as Note).state === "done" &&
						(value as Note).first + IDEMPOTENCY_TTL_MS < now();
				if (old) await notes.delete(name);
			}
		},
	};
}
type NoteStore = ReturnType<typeof noteStore>;

/** The server took a write: its link is the row's newest, and its undo puts back what was there before. */
async function take(
	store: NoteStore,
	inFlight: ReadonlySet<string>,
	key: string,
	note: Note,
	told: Fields | null,
): Promise<void> {
	if (note.before !== undefined && "expense" in note.link)
		await store.rememberUndo(told?.undo ?? told?.redo, {
			expense: { id: note.link.expense.id, categoryId: note.before },
		});
	await store.put(key, { ...note, state: "taken" });
	// What waited about the row before is over. One that was sent later is not:
	// nobody has said yet what became of it.
	for (const [other, older] of await store.all()) {
		if (other === key || inFlight.has(other)) continue;
		if (rowOf(older.link) !== rowOf(note.link)) continue;
		if (older.state !== "sent")
			await store.put(other, { ...older, state: "done" });
		else if (older.last <= note.last) await store.drop(other);
	}
}

/** Settles writes nobody heard an answer to by what the server says of their keys. */
function asking(parts: LinkParts, store: NoteStore) {
	const { inFlight, now, replay, report } = parts;
	/** About one row, or every one. Rejects when the server cannot be asked. */
	return async function ask(row?: string): Promise<void> {
		for (const [key, note] of await store.all()) {
			if (note.state !== "sent" || inFlight.has(key)) continue;
			if (row !== undefined && rowOf(note.link) !== row) continue;
			const said = await replay(note.route, note.sent, key);
			if ("told" in said) {
				await take(store, inFlight, key, note, said.told);
				continue;
			}
			if (said.code === "idempotency_in_progress") continue;
			const received = said.code !== "idempotency_key_unknown";
			if (!received && now() < note.last + MAY_ARRIVE_MS) continue;
			// It never got there. Past the life of the server's record nobody can
			// say so, and a key that names another request proves nothing either.
			if (received || now() >= note.first + IDEMPOTENCY_TTL_MS)
				await report(LINK + key, note.link, EXPIRED);
			await store.drop(key);
		}
	};
}

/** Lays the links of taken writes on their rows. */
function laying({ act, report }: LinkParts, store: NoteStore) {
	/**
	 * `synced`: the writes the server had before a sync that brought everything,
	 * so a row that is not here now is gone. Answers whether a link still waits.
	 */
	return async function lay(synced?: ReadonlySet<string>): Promise<boolean> {
		let waits = false;
		// A write of the same row that is taken meanwhile lays its own link after
		// this one: the store runs actions in the order they are given.
		for (const [key, note] of await store.all()) {
			if (note.state !== "taken") continue;
			const refusal = await act(LINK + key, note.link);
			// No keys or no rows yet: later.
			if (refusal?.status === 423 || refusal?.status === 503) return true;
			if (refusal?.status === 404 && !synced?.has(key)) {
				waits = true;
				continue;
			}
			if (refusal && refusal.status !== 404)
				await report(LINK + key, note.link, refusal);
			await store.put(key, { ...note, state: "done" });
		}
		return waits;
	};
}

/** The person's links as the rows say them, with the ones that still wait for their row on top. */
const linksOver =
	({ readLinks }: LinkParts, store: NoteStore): ReadLinks =>
	async (input) => {
		const waiting: Record<string, string | null> = {};
		for (const [, { state, link }] of await store.all())
			if (state === "taken" && "expense" in link)
				waiting[link.expense.id] = link.expense.categoryId;
		return readLinks({ ...input, waiting });
	};

/** What a write sends and links; null when it can leave no link. */
async function draftOf(
	store: NoteStore,
	route: string,
	input: Fields,
	held: Note | undefined,
	newId: () => string,
): Promise<{ sent: Fields; link: SetLinks | null } | null> {
	if (route === "shared-expenses.undo") {
		const link = (await store.undoOf(input.token))?.link;
		return link ? { sent: input, link } : null;
	}
	if (!LINK_FIELD[route]) return null;
	// A row the phone names can be found again whatever became of the answer.
	const id = text(input.id) ?? text(held?.sent.id) ?? newId();
	return {
		sent: { ...withoutLink(route, input), id },
		link: linkOf(route, input, id),
	};
}

const nothing = async () => undefined;
const unlinked = (sent: Fields): LinkedWrite => ({
	sent,
	prepare: nothing,
	taken: nothing,
	refused: nothing,
	unknown: () => undefined,
});

/** One write around its note. `held` is what an earlier try under the same key left. */
function noted(
	store: NoteStore,
	inFlight: Set<string>,
	key: string,
	note: Note,
	held: Note | undefined,
): LinkedWrite {
	// Its link was laid, or a later write took its place: a retry changes nothing.
	if (held && held.state !== "sent") return unlinked(note.sent);
	return {
		sent: note.sent,
		async prepare() {
			inFlight.add(key);
			await store.put(key, note);
		},
		async taken(told) {
			await take(store, inFlight, key, note, told);
			inFlight.delete(key);
		},
		async refused(status) {
			inFlight.delete(key);
			// A 403 comes before the server looks at the key, and a 422 may say it
			// is another request's: neither says what became of an earlier try.
			if (held && (status === 403 || status === 422))
				await store.put(key, held);
			else await store.drop(key);
		},
		unknown: () => void inFlight.delete(key),
	};
}

export function createLinkNotes(parts: LinkParts) {
	const { inFlight, now } = parts;
	const store = noteStore(parts);
	const ask = asking(parts, store);
	const ownLinks = linksOver(parts, store);

	/** The category an expense has now, once it is known what every earlier write of it did. */
	async function categoryBefore(
		id: string,
	): Promise<{ category: string | null; isUnread: boolean }> {
		await ask(id);
		const { categories } = await ownLinks({ expenseIds: [id] });
		const shown = categories[id]?.id ?? null;
		// One that was picked and waits for its row counts, not what the row says.
		const isPicked = (await store.all()).some(
			([, { state, link }]) => state === "taken" && rowOf(link) === id,
		);
		const unread = shown || isPicked ? null : await parts.unreadCategoryOf(id);
		return { category: shown ?? unread, isUnread: unread !== null };
	}

	/** A shared write that gives a row a link, or its undo; null for any other route. */
	async function writing(
		route: string,
		input: Fields,
		key: string,
		newId: () => string,
	): Promise<LinkedWrite | null> {
		const held = await store.get(key);
		const made = await draftOf(store, route, input, held, newId);
		if (!made) return null;
		const { sent, link } = made;
		if (!link) return unlinked(sent);
		let before = held?.before;
		if (!held && route !== "shared-expenses.create" && "expense" in link) {
			const { id, categoryId } = link.expense;
			const now = await categoryBefore(id);
			// Nobody can say what it is: it stays, unless another one was picked.
			if (now.isUnread && (categoryId ?? now.category) === now.category)
				return unlinked(sent);
			before = now.category;
		}
		const note: Note = {
			...(before === undefined ? {} : { before }),
			route,
			sent,
			link,
			state: "sent",
			first: held?.first ?? now(),
			last: now(),
		};
		return noted(store, inFlight, key, note, held);
	}

	return {
		ask,
		lay: laying(parts, store),
		writing,
		ownLinks,
		prune: store.prune,
		/** Whether a write is not settled yet. */
		waiting: async () =>
			(await store.all()).some(([, { state }]) => state !== "done"),
		/** The writes the server is known to have. */
		takenNow: async (): Promise<ReadonlySet<string>> =>
			new Set(
				(await store.all()).flatMap(([key, { state }]) =>
					state === "taken" ? [key] : [],
				),
			),
	};
}
export type LinkNotes = ReturnType<typeof createLinkNotes>;
