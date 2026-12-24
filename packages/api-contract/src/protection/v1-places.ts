/**
 * Where each v1 route of a protected account is answered. The one list: the
 * phone's router (packages/device-server) asks it before every call and the
 * bundle of server code answers only what it calls "phone".
 *
 * - "server": the request goes out. The route is public, on V1_ALLOWED, or
 *   about costs shared with other people, which stay readable to the server
 *   (a labeled part of the threat model).
 * - "phone": personal. The phone answers from its own rows; no request is made.
 * - "locked": refused on the phone with `protected_account`.
 *
 * A route is placed by its own entry (public, V1_ALLOWED or ROUTES),
 * else by its group. v1-places.test.ts fails on a route, or a group, in none
 * or in two. A route in none is locked, so a forgotten one never leaves.
 */
import type { ContractEntry } from "../common/meta";
import { V1_ALLOWED } from "./v1-allowed";

export type Place = "server" | "phone" | "locked";

type Entry = { place: Place; why: string };

const REFUSED = "Not cleared for a protected account (v1-allowed.ts)";
const RULES: Entry = {
	place: "locked",
	why: "Automatic income rules do not run without the server",
};
const FORGIVE: Entry = {
	place: "server",
	why: "Writes a payment the other person sees",
};

/** Single routes that are not where their group is, and why. */
export const ROUTES: Readonly<Record<string, Entry>> = {
	"budget.createRule": RULES,
	"budget.updateRule": RULES,
	"budget.reorderRules": RULES,
	"budget.archiveRule": RULES,
	"budget.applyRule": RULES,
	"budget.previewApplyRule": RULES,
	"budget.forgive": FORGIVE,
	"budget.previewForgive": FORGIVE,
	"budget.unforgive": FORGIVE,
	"budget.previewUnforgive": FORGIVE,
	"budget.export": {
		place: "locked",
		why: "A zip the server builds; the phone has its own export",
	},
	"entry.setDefaultRateType": {
		place: "server",
		why: "A preference on the user row, which stays plain",
	},
	"projects.setAnalyticsExclusion": {
		place: "phone",
		why: "The person's own reports; the column is sealed",
	},
	"profile.stats": {
		place: "locked",
		why: "Sums the ledger on the server, for the web's profile page",
	},
	"protection.exportRows": {
		place: "locked",
		why: "Sends the plain rows for turning protection on; there are none after",
	},
	"settings.aiStatus": {
		place: "locked",
		why: "AI import reads titles on the server",
	},
};

/**
 * Routes the phone answers in part. `token`: an undo the phone did not make is
 * the server's (a forgiven balance). `columns`: the fields kept in the clear
 * on the user row are the server's (inventory.ts says which).
 */
export const SERVER_PART: Readonly<Record<string, "token" | "columns">> = {
	"budget.undo": "token",
	"budget.previewUndo": "token",
	"settings.update": "columns",
};

/** Every group with a route that has no entry of its own. */
export const GROUPS: Readonly<Record<string, Entry>> = {
	accounts: { place: "phone", why: "Balances and net worth" },
	budget: { place: "phone", why: "Envelopes, limits and movements" },
	categories: { place: "phone", why: "Category names" },
	currencies: { place: "phone", why: "Rates beside own accounts and spending" },
	entry: { place: "phone", why: "The composer's lists" },
	expenses: { place: "phone", why: "The ledger" },
	figures: { place: "phone", why: "Sums of the ledger" },
	income: { place: "phone", why: "The ledger" },
	"needs-you": { place: "phone", why: "Built from the ledger" },
	recurring: { place: "phone", why: "Recurring templates" },
	search: { place: "phone", why: "Searches titles and notes" },
	settings: { place: "phone", why: "The sealed settings record" },
	transfers: { place: "phone", why: "Moves between own accounts" },

	activity: { place: "server", why: "What happened on shared costs" },
	"billing-periods": { place: "server", why: "Shared projects" },
	corrections: { place: "server", why: "Shared costs" },
	notifications: { place: "server", why: "Notices about shared costs only" },
	"payment-methods": {
		place: "server",
		why: "Shown to the people who pay you",
	},
	payments: { place: "server", why: "Payments between people" },
	people: { place: "server", why: "What is owed between people" },
	projects: { place: "server", why: "Shared projects" },
	"shared-expenses": { place: "server", why: "Shared costs" },

	exports: {
		place: "locked",
		why: "The server builds the file from the ledger",
	},
	feedback: { place: "locked", why: REFUSED },
	imports: {
		place: "locked",
		why: "The server reads the file (CSV and AI import)",
	},
	"invite-codes": { place: "locked", why: REFUSED },
	sync: { place: "locked", why: "Plain rows, for the engine this replaces" },
	webhooks: { place: "locked", why: "Would send personal events out" },
};

/** Every place the lists give a route: one, unless a list is wrong. */
export function placesOf(route: ContractEntry): Place[] {
	const own: Place[] = [];
	if (route.meta.scope === "public") own.push("server");
	if (Object.hasOwn(V1_ALLOWED, `${route.method} ${route.path}`))
		own.push("server");
	const entry = ROUTES[route.key.join(".")];
	if (entry) own.push(entry.place);
	if (own.length > 0) return own;
	const group = GROUPS[route.key[0] as keyof typeof GROUPS];
	return group ? [group.place] : [];
}

/** Where a route is answered. Fails closed: no single place means locked. */
export function placeOf(route: ContractEntry): Place {
	const [place, second] = placesOf(route);
	return place && !second ? place : "locked";
}
