// What packages/device-sync asks of this phone, for one account: the vault and
// the plain rows through the API client, the keys from the key holder, and the
// server's handlers from the bundle.
import type { RetrospendClient } from "@retrospend/api-client";
import { withSharedLinks } from "@retrospend/api-contract/protection-shared-links";
import {
	SHARED_ROW_MODELS,
	type SharedRow,
} from "@retrospend/api-contract/protection-shared-rows";
import { type Primitives, rowIdKey } from "@retrospend/crypto";
import type {
	CacheStore,
	DurableStore,
	FullRow,
	Host,
	Keys,
} from "@retrospend/device-sync/types";
import type { CurrentKeys } from "./keys";

type CallOptions = { signal?: AbortSignal };
/** Gives up on a call that gets no answer. */
export type Timed = <T>(
	run: (options: CallOptions) => Promise<T>,
) => Promise<T>;

export interface HostParts {
	userId: string;
	api: RetrospendClient;
	timed: Timed;
	primitives: Primitives;
	/** The holder's keys now; null when it has none. */
	keys(): CurrentKeys | null;
	bundle: Pick<Host, "handlers"> & { createDeviceDb: Host["newDb"] };
	/** The phone's own zone, until the account's is known. */
	phoneZone(): string;
	now(): number;
	warn(what: string, detail?: string): void;
}

/** A host without its two stores, which a turn-on reads into memory. */
export type AccountHost = Omit<Host, "actions" | "cache"> & {
	forgetKeys(): void;
};

const ZONE = "host:zone";

/** `cache` remembers the account's zone; null for a store that is read and thrown away. */
export async function accountHost(
	parts: HostParts,
	cache: CacheStore | null,
): Promise<AccountHost> {
	const { userId, api, timed, primitives } = parts;
	// The server reads a person's days in the zone they saved, as the app sends
	// none of its own, so the phone does too.
	let zone = cache ? (await cache.entries(ZONE))[0]?.[1] : undefined;
	let named: { by: Uint8Array; key: Uint8Array } | null = null;
	const forgetKeys = () => {
		named?.key.fill(0);
		named = null;
	};

	function keys(): Keys | null {
		const held = parts.keys();
		if (!held) return null;
		try {
			const by = held.accountKey();
			if (named?.by !== by) {
				forgetKeys();
				named = { by, key: rowIdKey(primitives, by) };
			}
			return {
				userId,
				sealWith: held.sealKey(),
				find: held.findKey,
				idKey: (named as { key: Uint8Array }).key,
			};
		} catch {
			// Wiped a moment ago, or not the server's key set any more.
			return null;
		}
	}

	async function shared(): Promise<FullRow[]> {
		const { rows } = await timed((o) => api.sync.sharedRows(undefined, o));
		// A newer server may send a table this app has no code for.
		const known = rows.filter((r) => SHARED_ROW_MODELS.includes(r.table));
		if (known.length < rows.length) parts.warn("Shared rows of a newer server");
		// The person's own links are sealed records: device-sync lays them on.
		const whole = withSharedLinks(known as SharedRow[], []).map((r) => ({
			table: r.table,
			id: String(r.row.id),
			row: r.row,
		}));
		const own = whole.find((r) => r.table === "User" && r.id === userId);
		const told = own?.row.timeZone;
		if (typeof told === "string" && told !== zone) {
			zone = told;
			await cache?.commit([[ZONE, told]]);
		}
		return whole;
	}

	async function rates(since?: string): Promise<FullRow[]> {
		const { rates: all } = await timed((o) =>
			api.currencies.dailyRates(undefined, o),
		);
		return all
			.filter((rate) => !since || rate.updatedAt > since)
			.map(({ unitsPerUsd, ...rate }) => ({
				table: "ExchangeRate",
				id: rate.id,
				row: { ...rate, rate: unitsPerUsd, createdAt: rate.updatedAt },
			}));
	}

	return {
		vault: {
			changes: (q) => timed((o) => api.vault.changes(q, o)),
			writes: (w) => timed((o) => api.vault.writes(w, o)),
		},
		keys,
		crypto: primitives,
		rows: { shared, rates },
		handlers: parts.bundle.handlers,
		newDb: parts.bundle.createDeviceDb,
		timeZone: () => zone ?? parts.phoneZone(),
		now: parts.now,
		sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
		warn: parts.warn,
		forgetKeys,
	};
}

/** One account's part of the app's durable store. */
export function durablePart(
	store: DurableStore,
	accountScope: string,
): DurableStore {
	const prefix = `protected:${accountScope}:`;
	return {
		get: (key) => store.get(prefix + key),
		set: (key, value) => store.set(prefix + key, value),
		delete: (key) => store.delete(prefix + key),
		keys: async (under) =>
			(await store.keys(prefix + under)).map((key) => key.slice(prefix.length)),
	};
}
