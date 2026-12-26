import type { RetrospendClient } from "@retrospend/api-client";
import { categoryTone } from "@retrospend/domain/category-tone";
import type { ReadCache } from "@/data/cache";
import { callFor, currentReader, readWith } from "@/features/read/reader";
import {
	byName,
	type DeviceView,
	layOverDevice,
} from "@/features/settings/categories/deviceView";
import type { CategoryColor } from "@/features/settings/categories/source";
import type {
	EntryCatalog,
	EntryCategory,
	EntryPerson,
	EntryProject,
} from "./types";

// Categories, people and currencies for the composers. Cached first so the
// composer opens offline, then refreshed from API v1 (same pattern as
// Activity). A failed refresh keeps the cache.

// The response types come from the typed client, so the app needs no zod.
type CategoryDto = Awaited<
	ReturnType<RetrospendClient["categories"]["list"]>
>["items"][number];
type Currency = Awaited<
	ReturnType<RetrospendClient["currencies"]["list"]>
>["items"][number];
type RecentEntries = Awaited<
	ReturnType<RetrospendClient["expenses"]["list"]>
>["items"];
type EntryCatalogDto = Awaited<
	ReturnType<RetrospendClient["entry"]["catalog"]>
>;
type ProjectItem = Awaited<
	ReturnType<RetrospendClient["projects"]["list"]>
>["items"][number];
type PeopleOverview = Awaited<ReturnType<RetrospendClient["people"]["list"]>>;

export const ENTRY_CATALOG_CACHE = {
	name: "entry-catalog",
	schema: 7,
} as const;

const PAGE = 200;
/** How many of the latest entries the recent currencies are read from. */
const RECENT_ENTRIES = 40;
const RECENT_CURRENCIES = 5;
const MAX_CURRENCY_PAGES = 5;

/** The categories the server listed, as the composers hold them. */
export function entryCategoriesOf(categories: CategoryDto[]): EntryCategory[] {
	return categories.map((c) => ({
		id: c.id,
		name: c.name,
		icon: c.icon,
		tone: c.tone,
		excludeByDefault: c.excludeByDefault,
		uses: c.expenseCount,
		kind: c.kind,
		version: c.version,
	}));
}

/** The listed categories alone, asked for again when the phone's own writes move. */
export async function fetchEntryCategories(
	api: RetrospendClient,
): Promise<EntryCategory[]> {
	return entryCategoriesOf((await api.categories.list({ limit: PAGE })).items);
}

/**
 * The composers' categories under the device's view: the same rule as the
 * Categories list (`layOverDevice`, the one owner of which categories the
 * phone shows and which of their fields), so a category made offline is
 * listed, and a count switch made offline sets the default of a new expense.
 * Only the device's fields change; the listed use count stays.
 */
export function entryCategoriesWithDevice(
	listed: readonly EntryCategory[],
	view: DeviceView,
): EntryCategory[] {
	return byName(
		layOverDevice(
			listed.map((c) => ({ ...c, version: c.version ?? -1 })),
			view,
		).map(({ device, listed: row, version }): EntryCategory => {
			if (!device) return { ...(row as EntryCategory), version };
			return {
				id: device.id,
				// A row whose text the device cannot read keeps the listed name.
				name: device.name || (row?.name ?? ""),
				icon: device.icon,
				tone: categoryTone(device.color as CategoryColor),
				excludeByDefault: device.excludeByDefault,
				uses: row?.uses ?? 0,
				kind: device.kind === "INCOME" ? "income" : "expense",
				version,
			};
		}),
	);
}

export function catalogFrom(input: {
	categories: CategoryDto[];
	overview: PeopleOverview;
	currencies: Currency[];
	recent: RecentEntries;
	places?: EntryCatalogDto["places"];
	projects?: ProjectItem[];
	home: string;
	fallback: string;
	hasBudget: boolean | null;
}): EntryCatalog {
	const {
		categories,
		overview,
		currencies,
		recent,
		places = [],
		projects = [],
		home,
		fallback,
		hasBudget,
	} = input;
	const priced = currencies
		.filter((c) => c.rateTypes.length > 0)
		.map((c) => c.code);
	const people: EntryPerson[] = overview.people
		.slice()
		.sort((a, b) =>
			(b.lastShared?.date ?? "").localeCompare(a.lastShared?.date ?? ""),
		)
		.map(({ person }) => ({
			type: person.type,
			id: person.id,
			name: person.name,
			imageUrl: person.imageUrl,
		}));
	return {
		categories: entryCategoriesOf(categories),
		people,
		// The home currency first, then the default one, then the rest by code.
		currencies: [...new Set([home, fallback, ...priced.sort()])],
		recentCurrencies: [
			...new Set(recent.map((entry) => entry.amount.currency)),
		].slice(0, RECENT_CURRENCIES),
		places: places.map((p) => ({
			id: p.id,
			name: p.name,
			type: p.type,
			currency: p.currency,
			balance: p.balance
				? { minor: p.balance.minor, currency: p.balance.currency }
				: undefined,
			inBudget: p.inBudget,
		})),
		projects: addableProjects(projects),
		hasBudget,
	};
}

/**
 * The projects an expense can go into, as on the web: active ones where you
 * are a member who may add (a viewer may not). The server checks it again.
 */
export function addableProjects(projects: ProjectItem[]): EntryProject[] {
	return projects
		.filter((p) => p.status === "ACTIVE" && p.myRole && p.myRole !== "VIEWER")
		.map((p) => ({
			id: p.id,
			name: p.name,
			imageUrl: p.imageUrl,
			currency: p.currency,
			peopleCount: p.peopleCount,
			people: (p.people ?? []).map((m) => ({
				id: m.id,
				name: m.name,
				imageUrl: m.imageUrl,
			})),
		}));
}

/** Every currency the server lists. */
export async function fetchAllCurrencies(
	api: RetrospendClient,
): Promise<Currency[]> {
	const out: Currency[] = [];
	let cursor: string | undefined;
	const reader = currentReader();
	for (let page = 0; page < MAX_CURRENCY_PAGES; page++) {
		const next = await callFor(reader, () =>
			api.currencies.list({ limit: PAGE, cursor }),
		);
		out.push(...next.items);
		if (!next.nextCursor) break;
		cursor = next.nextCursor;
	}
	return out;
}

export async function fetchEntryCatalog(
	api: RetrospendClient,
	me: { homeCurrency: string; defaultCurrency: string },
): Promise<EntryCatalog> {
	const [categories, overview, currencies, recent, verdict, places, projects] =
		await Promise.all([
			api.categories.list({ limit: PAGE }),
			api.people.list(),
			fetchAllCurrencies(api),
			// A failed read only leaves the Recent group out.
			api.expenses.list({ limit: RECENT_ENTRIES }).then(
				(page) => page.items,
				() => [],
			),
			// Null means no envelope budget yet. A server without the budget routes
			// leaves it unknown, and Use my plan stays off the screen.
			api.budget.verdict({}).then(
				(v) => v !== null,
				() => null,
			),
			// Without them transfers and projects stay off the screen.
			api.entry.catalog().then(
				(c) => c.places,
				() => [],
			),
			api.projects.list().then(
				(p) => p.items,
				() => [],
			),
		]);
	return catalogFrom({
		categories: categories.items,
		overview,
		currencies,
		recent,
		places,
		projects,
		home: me.homeCurrency,
		fallback: me.defaultCurrency,
		hasBudget: verdict,
	});
}

export type CatalogState =
	| { status: "loading" }
	| { status: "ready"; catalog: EntryCatalog; stale: boolean }
	| { status: "error" };

/** Cached catalog first (`onCached`), then the server. */
export async function loadEntryCatalog(
	api: RetrospendClient,
	cache: ReadCache,
	me: { homeCurrency: string; defaultCurrency: string },
	onCached: (state: CatalogState) => void,
): Promise<CatalogState> {
	const cached = await cache.read<EntryCatalog>(
		ENTRY_CATALOG_CACHE.name,
		ENTRY_CATALOG_CACHE.schema,
	);
	if (cached) {
		onCached({ status: "ready", catalog: cached.data, stale: true });
	}
	try {
		const { data: catalog, since } = await readWith(() =>
			fetchEntryCatalog(api, me),
		);
		if (since !== null) return { status: "ready", catalog, stale: true };
		await cache.write(
			ENTRY_CATALOG_CACHE.name,
			ENTRY_CATALOG_CACHE.schema,
			catalog,
		);
		return { status: "ready", catalog, stale: false };
	} catch {
		return cached
			? { status: "ready", catalog: cached.data, stale: true }
			: { status: "error" };
	}
}

/** The categories to show as chips: the most used, and the picked one. */
export function recentCategories(
	catalog: EntryCatalog,
	count: number,
	picked: string | null,
) {
	const top = catalog.categories
		.slice()
		.sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name))
		.slice(0, count);
	const pickedCategory = picked
		? catalog.categories.find((c) => c.id === picked)
		: undefined;
	// A picked category outside the recents takes the first slot, so nothing
	// moves while someone taps.
	return pickedCategory && !top.some((c) => c.id === pickedCategory.id)
		? [pickedCategory, ...top.slice(0, count - 1)]
		: top;
}
