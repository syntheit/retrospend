// What a protected phone keeps of the server's answers, so its screens work
// with no connection: people, projects, shared costs, currencies and the
// person's plain settings, which the server can read anyway. Everything else
// on the screens comes from the phone's own rows. An answer is kept as the
// server gave it: the person's own categories are laid over it after this
// (packages/device-server, links.ts), so none is in here.
//
// It is in the account's cache file, encrypted under the account's store key
// like its rows. A session the server ends empties it, and a sign-out destroys
// the key (data/device-store.ts).
import type { RetrospendClient, RouteCall } from "@retrospend/api-client";
import { createReadCache, type ReadCache } from "@/data/cache";
import type { KeyValueStore } from "@/data/store";
import { fetchAllCurrencies } from "@/features/entry/catalog";
import { ENTITY_CACHE_LIMIT } from "@/features/read/loadCached";
import type { Reader } from "@/features/read/reader";
import { appBuild } from "@/lib/appVersion";

/**
 * The routes whose last answer stands in for the server's. A new one is not
 * kept until it is named here; kept-answers.test.ts says of each other read
 * the server answers why it is not.
 */
export const KEPT_ROUTES: ReadonlySet<string> = new Set([
	"currencies.list",
	"notifications.getPreferences",
	"notifications.list",
	"payment-methods.list",
	"people.get",
	"people.list",
	"profile.get",
	"projects.get",
	"projects.list",
	"projects.summary",
	"shared-expenses.get",
]);

const PREFIX = "kept.";
const SCHEMA = 1;
/** How long a screen waits for the server when the phone has an answer of before. */
export const PATIENCE_MS = 4000;

const nameOf = (route: string, input: unknown): string => {
	const given = Object.entries((input ?? {}) as object)
		.filter(([, value]) => value !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : 1));
	return `${PREFIX}${route}:${JSON.stringify(given)}`;
};

/** The answers of an account, in its cache file. */
export const keptIn = (store: KeyValueStore, scope: string): ReadCache =>
	createReadCache(store, scope, undefined, { build: appBuild().build });

/** Whether the server had no say: no answer, or one that is about itself and not about the row. */
function isNoAnswer(error: unknown): boolean {
	const { status } = (error ?? {}) as { status?: number };
	return status === undefined || status >= 500 || status === 429;
}

/** Resolves to null after `ms`; `stop` leaves no timer behind. */
function pause(ms: number): { over: Promise<null>; stop: () => void } {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const over = new Promise<null>((done) => {
		timer = setTimeout(() => done(null), ms);
	});
	return { over, stop: () => clearTimeout(timer) };
}

/**
 * `send` with the answers of `KEPT_ROUTES` kept, and given again when the server
 * does not answer. `cache` is the account's of this call, null while its store
 * is not open. Only a call of a `reader` is given one of before, and the reader
 * is told: whoever cannot say that its answer is old gets the failure.
 */
export function keepingAnswers(
	send: RouteCall,
	cache: ReadCache | null,
	reader: Reader | null,
): RouteCall {
	return async (path, input, options) => {
		const route = path.join(".");
		if (!cache || !KEPT_ROUTES.has(route)) return send(path, input, options);
		const name = nameOf(route, input);
		const before = async () => {
			// Whoever gave up on the call wants no answer.
			if (!reader || options.signal?.aborted) return null;
			const kept = await cache.read(name, SCHEMA).catch(() => null);
			if (kept && !(reader.since && reader.since < kept.fetchedAt))
				reader.since = kept.fetchedAt;
			return kept;
		};
		const asked = send(path, input, options).then(
			async (answer) => {
				// Not kept is no reason to fail the read.
				await cache
					.write(name, SCHEMA, answer)
					.then(() => cache.prune(`${PREFIX}${route}:`, ENTITY_CACHE_LIMIT))
					.catch(() => undefined);
				return { data: answer };
			},
			async (error) => {
				if (isNoAnswer(error)) {
					const kept = await before();
					if (kept) return kept;
				} else await cache.prune(name, 0).catch(() => undefined);
				throw error;
			},
		);
		const patience = pause(PATIENCE_MS);
		try {
			const first = await Promise.race([asked, patience.over]);
			return (first ?? (await before()) ?? (await asked)).data;
		} finally {
			patience.stop();
			// It may still fail after an answer of before was given.
			asked.catch(() => undefined);
		}
	};
}

const FILL_AFTER_MS = 24 * 60 * 60 * 1000;
/** What adding an expense, Home and Settings need, by the route that says how old it is. */
const NEEDED: readonly [
	route: string,
	input: object | undefined,
	ask: (api: RetrospendClient) => Promise<unknown>,
][] = [
	["people.list", undefined, (api) => api.people.list()],
	["projects.list", undefined, (api) => api.projects.list()],
	["currencies.list", { limit: 200 }, fetchAllCurrencies],
	["profile.get", undefined, (api) => api.profile.get()],
];

/**
 * After a sync: asks for what the screens need and this phone does not have, or
 * has not heard in a day, so a phone that goes offline before any of them was
 * opened can still add an expense. `api` is the account's, which keeps it.
 */
export async function fillKept(
	api: RetrospendClient,
	cache: ReadCache,
	now = Date.now(),
): Promise<void> {
	for (const [route, input, ask] of NEEDED) {
		const kept = await cache.read(nameOf(route, input), SCHEMA);
		if (!kept || now - Date.parse(kept.fetchedAt) > FILL_AFTER_MS)
			await ask(api);
	}
}

/** Protection is off: the ordinary cache takes over. */
export const dropKept = (cache: ReadCache): Promise<void> =>
	cache.prune(PREFIX, 0);
