/**
 * The person's own category and envelope on shared rows. They never go in a
 * request: the router takes them out of a shared write, sends the rest, and
 * stores them as a sealed link once the phone has the row the server made.
 *
 * What is still to be linked is noted durably before the write leaves, so an
 * app that dies after the server answered finishes it the next time: the note
 * is settled after a sync, when the row is there or is not coming.
 */
import { sha256Hex } from "@retrospend/domain/sha256";
import type { PersonalStore, Refusal } from "./types";

/** The input of the phone's own action ["phone", "setLinks"]. */
export type SetLinks =
	| {
			expense: {
				id: string;
				categoryId: string | null;
				/** Set when it is not known whether the server took the edit: only if the row says what was sent. */
				ifSaved?:
					| { description: string; amount: string; currency: string }
					| undefined;
			};
	  }
	| { forgive: { paymentId: string; envelopeId: string | null } };

/** What ["phone", "links"] is asked, and answers. */
export interface LinksInput {
	expenseIds?: readonly string[];
	projectId?: string;
}
export interface OwnCategory {
	id: string;
	name: string;
	icon: string | null;
	color: string;
	tone: number;
}
export interface OwnLinks {
	categories: Record<string, OwnCategory>;
	excludeFromAnalytics: boolean;
}

export const SET_LINKS = ["phone", "setLinks"] as const;
export const READ_LINKS = ["phone", "links"] as const;

type Fields = Readonly<Record<string, unknown>>;
type Notes = PersonalStore["notes"];

/** The one sealed field each shared write may be given. outgoing.ts finds any other, and the call throws. */
export const LINK_FIELD: Readonly<Record<string, string>> = {
	"shared-expenses.create": "categoryId",
	"shared-expenses.previewCreate": "categoryId",
	"shared-expenses.update": "categoryId",
	"shared-expenses.previewUpdate": "categoryId",
	"budget.forgive": "envelopeId",
	"budget.previewForgive": "envelopeId",
};

const text = (value: unknown): string | null =>
	typeof value === "string" ? value : null;

/** The link a write asks for, or null when it leaves the row without one. */
function linkOf(route: string, input: Fields, id: string): SetLinks | null {
	if (route === "budget.forgive") {
		const envelopeId = text(input.envelopeId);
		return envelopeId ? { forgive: { paymentId: id, envelopeId } } : null;
	}
	const categoryId = text(input.categoryId);
	// An edit without a category clears it, as the server's does.
	if (route === "shared-expenses.create" && !categoryId) return null;
	return { expense: { id, categoryId } };
}

const LINK = "link:";
/** How long a write whose answer was lost may still reach the server: until then a row that is not there says nothing. */
export const MAY_ARRIVE_MS = 10 * 60 * 1000;
interface LinkNote {
	link: SetLinks;
	at: number;
}
/** The row a link is about. */
const rowOf = (link: SetLinks) =>
	"expense" in link ? link.expense.id : link.forgive.paymentId;
const UNDO = "undo-link:";
const UNDO_MS = 24 * 60 * 60 * 1000;
const undoKey = (token: string) => UNDO + sha256Hex(token);

interface UndoNote {
	link: SetLinks;
	/** What it is before the undo: the link a redo puts back. */
	expires: number;
}

/** What the router asks to have done around one shared write. */
export interface LinkedWrite {
	/** What goes to the server. */
	sent: Fields;
	/** Notes the link; before the request. */
	prepare(): Promise<void>;
	/** The server took it: the link stands whatever the row says now. */
	taken(told: Fields): Promise<void>;
	/** The server did not store it: the link is dropped. */
	refused(): Promise<void>;
	/** Nobody knows: the note waits for a sync to tell. */
	unknown(): unknown;
}

/** Runs an action of the phone's own. */
type Act = (key: string, link: SetLinks) => Promise<Refusal | null>;
type ReadLinks = (input: LinksInput) => Promise<OwnLinks>;

export function createLinks(
	notes: Notes,
	act: Act,
	readLinks: ReadLinks,
	now: () => number,
) {
	/** Writes on their way: their notes are theirs to settle. */
	const inFlight = new Set<string>();

	const store = (key: string, link: SetLinks) =>
		notes.set(LINK + key, { link, at: now() } satisfies LinkNote);
	async function note(key: string, link: SetLinks) {
		inFlight.add(key);
		await store(key, link);
	}
	/** The server took a write of this row: what waited about it before is over. */
	async function stands(key: string, link: SetLinks) {
		for (const [name, value] of await notes.all())
			if (
				name.startsWith(LINK) &&
				name !== LINK + key &&
				rowOf((value as LinkNote).link) === rowOf(link)
			)
				await notes.delete(name);
		await store(key, link);
	}
	const drop = async (key: string) => {
		await notes.delete(LINK + key);
		inFlight.delete(key);
	};
	const categoryNow = async (id: string) =>
		(await readLinks({ expenseIds: [id] })).categories[id]?.id ?? null;
	const rememberUndo = (token: unknown, link: SetLinks) => {
		const value = text(token);
		const undo: UndoNote = { link, expires: now() + UNDO_MS };
		return value ? notes.set(undoKey(value), undo) : undefined;
	};

	return {
		/** Whether a note is waiting for a row. */
		waiting: async () =>
			(await notes.all()).some(([key]) => key.startsWith(LINK)),

		/**
		 * Stores the links that were noted, after a sync brought the rows. One
		 * whose row does not come belongs to a write the server never took;
		 * `isWhole` says the sync gave everything there is.
		 */
		async settle(isWhole: boolean): Promise<void> {
			for (const [name, value] of await notes.all()) {
				if (name.startsWith(UNDO)) {
					if ((value as UndoNote).expires < now()) await notes.delete(name);
					continue;
				}
				const key = name.slice(LINK.length);
				if (!name.startsWith(LINK) || inFlight.has(key)) continue;
				const { link, at } = value as LinkNote;
				const refusal = await act(name, link);
				// No keys or no rows yet: later.
				if (refusal?.status === 423 || refusal?.status === 503) return;
				const mayCome = !isWhole || now() < at + MAY_ARRIVE_MS;
				if (refusal?.status === 404 && mayCome) continue;
				await notes.delete(name);
			}
		},

		/** A shared write that gives a row a link, or its undo; null for any other route. */
		async writing(
			route: string,
			input: Fields,
			key: string,
			newId: () => string,
		): Promise<LinkedWrite | null> {
			if (route === "shared-expenses.undo") {
				const found = (await notes.all()).find(
					([name]) => name === undoKey(String(input.token)),
				);
				const link = (found?.[1] as UndoNote | undefined)?.link;
				if (!link || !("expense" in link)) return null;
				const { id } = link.expense;
				const before = await categoryNow(id);
				return {
					sent: input,
					prepare: () => note(key, link),
					taken: async (told) => {
						await rememberUndo(told.redo, {
							expense: { id, categoryId: before },
						});
						await stands(key, link);
						inFlight.delete(key);
					},
					refused: () => drop(key),
					unknown: () => inFlight.delete(key),
				};
			}
			const field = LINK_FIELD[route];
			if (!field) return null;
			// A row the phone names can be found again whatever became of the answer.
			const id = text(input.id) ?? newId();
			const { [field]: _own, ...rest } = input;
			const sent: Fields = { ...rest, id };
			const link = linkOf(route, input, id);
			const isEdit = route === "shared-expenses.update";
			const before = isEdit ? await categoryNow(id) : null;
			const unsure: SetLinks | null =
				isEdit && link && "expense" in link
					? {
							expense: {
								...link.expense,
								ifSaved: {
									description: String(sent.description),
									amount: String(sent.amount),
									currency: String(sent.currency),
								},
							},
						}
					: link;
			return {
				sent: route === "budget.forgive" ? { ...sent, envelopeId: null } : sent,
				prepare: async () => {
					if (unsure) await note(key, unsure);
				},
				taken: async (told) => {
					if (link) await stands(key, link);
					if (isEdit)
						await rememberUndo(told.undo, {
							expense: { id, categoryId: before },
						});
					inFlight.delete(key);
				},
				refused: () => drop(key),
				unknown: () => inFlight.delete(key),
			};
		},

		/** The input of a preview, without the link. */
		preview(route: string, input: Fields): Fields {
			const field = LINK_FIELD[route];
			if (!field || !(field in input)) return input;
			const { [field]: _own, ...sent } = input;
			return route === "budget.previewForgive"
				? { ...sent, envelopeId: null }
				: sent;
		},
	};
}

type Row = Fields & { id: string; category?: unknown };
const rowsIn = (value: unknown): Row[] =>
	Array.isArray(value) ? (value as Row[]) : [];

/** Lays the person's own links over what the server answers about shared rows: it holds none. */
export async function overlayLinks(
	route: string,
	answer: unknown,
	readLinks: ReadLinks,
): Promise<unknown> {
	const page = answer as Fields & { id: string };
	const withCategories = async (rows: Row[], projectId?: string) => {
		const own = await readLinks({
			expenseIds: rows.map((row) => row.id),
			...(projectId ? { projectId } : {}),
		});
		const laid = rows.map((row) => {
			const category = own.categories[row.id];
			return category ? { ...row, category } : row;
		});
		return { own, laid };
	};
	switch (route) {
		case "shared-expenses.get":
			return (await withCategories([page])).laid[0];
		case "people.get":
			return {
				...page,
				rows: (await withCategories(rowsIn(page.rows))).laid,
			};
		case "people.ledger":
			return {
				...page,
				items: (await withCategories(rowsIn(page.items))).laid,
			};
		case "projects.get": {
			const { own, laid } = await withCategories(
				rowsIn(page.expenses),
				page.id,
			);
			return {
				...page,
				expenses: laid,
				excludeFromAnalytics: own.excludeFromAnalytics,
			};
		}
		default:
			return answer;
	}
}
