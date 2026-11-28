// What the composers need to know about the person's data, as small plain
// objects (cached on the phone, so the composer opens offline).

export type PersonType = "user" | "guest" | "shadow";

export interface EntryPerson {
	type: PersonType;
	id: string;
	name: string;
	imageUrl: string | null;
}

export interface EntryCategory {
	id: string;
	name: string;
	/** Its icon key (a lucide name); null means the name's usual glyph. */
	icon: string | null;
	/** The category-n color slot, 1 to 21. */
	tone: number;
	/** Its expenses start left out of spending (Exclude turns on by itself). */
	excludeByDefault: boolean;
	/** Expenses filed under it: the most used come first as recents. */
	uses: number;
	/** Whether it files expenses or income; a cached catalog may lack it. */
	kind?: "expense" | "income";
	/**
	 * The version the server listed it at: the device's fields show over it only
	 * while the store stands on the same one (see `layOverDevice`). A catalog
	 * kept before it existed lacks it, and then the device's view never shows.
	 */
	version?: number;
}

export interface EntryPlace {
	id: string;
	name: string;
	/** The account's type, for example CASH or CHECKING. */
	type: string;
	currency: string;
	/** What it holds now, as the server states it (a debt is negative). */
	balance?: { minor: number; currency: string };
	/** Part of your budget. */
	inBudget?: boolean;
}

/** A project you can add expenses into (active, and you are not a viewer). */
export interface EntryProject {
	id: string;
	name: string;
	imageUrl: string | null;
	currency: string;
	peopleCount: number;
	/** The other members, for the faces on its row. */
	people: { id: string; name: string; imageUrl: string | null }[];
}

export interface EntryCatalog {
	categories: EntryCategory[];
	/** People you share with, the latest shared first. */
	people: EntryPerson[];
	/** Currencies the server holds a rate for, plus the home and default ones. */
	currencies: string[];
	/** Currencies of the latest entries, newest first, each once. */
	recentCurrencies: string[];
	/** Your open accounts, for transfers. */
	places: EntryPlace[];
	/** Projects an expense can go into. */
	projects: EntryProject[];
	/** Whether Use my plan has an envelope budget to fill; null when unknown. */
	hasBudget: boolean | null;
}

/** The person key the split rows and chips share: "user:abc". */
export function personKey(person: { type: PersonType; id: string }): string {
	return `${person.type}:${person.id}`;
}

/** The three things the composer adds. */
export type EntryMode = "expense" | "income" | "transfer";
