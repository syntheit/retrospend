/**
 * The person's own category and envelope on shared rows. They never go in a
 * request: the router takes them out of a shared write, sends the rest, and
 * stores them as a sealed link once the phone has the row the server made
 * (link-notes.ts). What the server answers about those rows gets them laid over
 * it here.
 */
import type { PreviewResult } from "@retrospend/api-contract";

/** The input of the phone's own action ["phone", "setLinks"]. */
export type SetLinks =
	| { expense: { id: string; categoryId: string | null } }
	| { forgive: { paymentId: string; envelopeId: string | null } };

/** What ["phone", "links"] is asked, and answers. */
export interface LinksInput {
	expenseIds?: readonly string[];
	projectId?: string;
	/** Categories of expenses whose link waits for a sync: they go before what the rows say. */
	waiting?: Readonly<Record<string, string | null>>;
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
/**
 * Previews of shared writes that move the person's own figures too: what they
 * spent, their budget. The server measures the shared rows alone, so the same
 * handler also runs on the phone, over its own rows (run.ts), and the two are
 * joined. `detail` says whose is shown: the names of the people on a split are
 * the server's, what a forgive charges the phone's.
 */
export const JOINED_PREVIEWS: Readonly<
	Record<string, { detail: "server" | "phone" }>
> = {
	"budget.previewForgive": { detail: "phone" },
	"shared-expenses.previewCreate": { detail: "server" },
	"shared-expenses.previewUpdate": { detail: "server" },
};
/** The phone's own run of one of them. */
export const onPhone = (preview: string) => ["phone", preview] as const;

export type Fields = Readonly<Record<string, unknown>>;
export type ReadLinks = (input: LinksInput) => Promise<OwnLinks>;

/** The one sealed field each shared write may be given. outgoing.ts finds any other, and the call throws. */
export const LINK_FIELD: Readonly<Record<string, string>> = {
	"shared-expenses.create": "categoryId",
	"shared-expenses.previewCreate": "categoryId",
	"shared-expenses.update": "categoryId",
	"shared-expenses.previewUpdate": "categoryId",
	"budget.forgive": "envelopeId",
	"budget.previewForgive": "envelopeId",
};

export const text = (value: unknown): string | null =>
	typeof value === "string" ? value : null;

/** What goes to the server of an input: everything but the link. */
export function withoutLink(route: string, input: Fields): Fields {
	const field = LINK_FIELD[route];
	if (!field) return input;
	const { [field]: _own, ...sent } = input;
	// The contract wants a forgive to name an envelope; null says none.
	return field === "envelopeId" ? { ...sent, envelopeId: null } : sent;
}

/** The link a write asks for, or null when it leaves the row without one. */
export function linkOf(
	route: string,
	input: Fields,
	id: string,
): SetLinks | null {
	if (route === "budget.forgive") {
		const envelopeId = text(input.envelopeId);
		return envelopeId ? { forgive: { paymentId: id, envelopeId } } : null;
	}
	const categoryId = text(input.categoryId);
	// An edit without a category clears it, as the server's does.
	if (route === "shared-expenses.create" && !categoryId) return null;
	return { expense: { id, categoryId } };
}

/** The row a link is about. */
export const rowOf = (link: SetLinks): string =>
	"expense" in link ? link.expense.id : link.forgive.paymentId;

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

/**
 * One preview of a write both sides have a part in: the server measured the
 * figures of shared rows, the phone every other one, over its own rows and with
 * the envelope the server is not told.
 */
export function joinPreviews(
	server: PreviewResult,
	phone: PreviewResult,
	detail: "server" | "phone",
): PreviewResult {
	const told = new Set(
		[...server.changes, ...server.unchanged, ...server.unavailable].map(
			({ id }) => id,
		),
	);
	const own = <F extends { id: string }>(figures: readonly F[]) =>
		figures.filter(({ id }) => !told.has(id));
	return {
		...(detail === "phone" ? phone : server),
		changes: [...server.changes, ...own(phone.changes)],
		unchanged: [...server.unchanged, ...own(phone.unchanged)],
		unavailable: [...server.unavailable, ...own(phone.unavailable)],
	};
}
