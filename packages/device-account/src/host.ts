// What packages/device-sync asks of this phone, for one account: the vault and
// the plain rows through the API client, the keys from the key holder, and the
// server's handlers from the bundle.
import type { RetrospendClient } from "@retrospend/api-client";
import { SHARED_ROW_MODELS } from "@retrospend/api-contract/protection-shared-rows";
import { type Primitives, rowIdKey, setSumKey } from "@retrospend/crypto";
import type { FullRow, Host, Keys } from "@retrospend/device-sync/types";
import type { HostNotes } from "./durable-part";
import { holdTogether } from "./hold-together";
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
	now(): number;
	/** The name of a default envelope that cannot be read, in the person's language. */
	defaultName(): string;
	warn(what: string, detail?: string): void;
}

/** A host without its two stores, which a turn-on reads into memory. */
export type AccountHost = Omit<Host, "actions" | "cache"> & {
	forgetKeys(): void;
	/** The zone of the account, once its own row was read; null while it has none. */
	savedZone(): string | null;
};

const ZONE = "zone";

/** `notes` remember the account's zone; null for a store that is read and thrown away. */
export async function accountHost(
	parts: HostParts,
	notes: HostNotes | null,
): Promise<AccountHost> {
	const { userId, api, timed, primitives } = parts;
	// The server reads a person's days in the zone they saved, as the app sends
	// none of its own, so the phone does too.
	let zone = (await notes?.get(ZONE)) ?? undefined;
	/** The keys derived from the account key `by`. */
	let derived: {
		by: Uint8Array;
		idKey: Uint8Array;
		sumKey: Uint8Array;
	} | null = null;
	const forgetKeys = () => {
		derived?.idKey.fill(0);
		derived?.sumKey.fill(0);
		derived = null;
	};

	function keys(): Keys | null {
		const held = parts.keys();
		if (!held) return null;
		try {
			const by = held.accountKey();
			if (derived?.by !== by) {
				forgetKeys();
				derived = {
					by,
					idKey: rowIdKey(primitives, by),
					sumKey: setSumKey(primitives, by),
				};
			}
			const { idKey, sumKey } = derived;
			return {
				userId,
				sealWith: held.sealKey(),
				find: held.findKey,
				idKey,
				sumKey,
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
		const own = known.find((r) => r.table === "User" && r.row.id === userId);
		const told = own?.row.timeZone;
		if (typeof told === "string" && told !== zone) {
			zone = told;
			await notes?.set(ZONE, told);
		}
		return known as unknown as FullRow[];
	}

	async function rates(): Promise<FullRow[]> {
		const { rates: all } = await timed((o) =>
			api.currencies.dailyRates(undefined, o),
		);
		return all.map(({ unitsPerUsd, ...rate }) => ({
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
		protection: () => timed((o) => api.protection.state(undefined, o)),
		keys,
		crypto: primitives,
		rows: { shared, rates },
		handlers: parts.bundle.handlers,
		newDb: parts.bundle.createDeviceDb,
		holdTogether: (db) =>
			holdTogether(db, { userId, defaultName: parts.defaultName() }),
		savedZone: () => zone ?? null,
		// Turning on saves one. Without it no phone uses its own: two of them
		// would put one expense on two days.
		timeZone: () => zone ?? "UTC",
		now: parts.now,
		sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
		warn: parts.warn,
		forgetKeys,
	};
}
