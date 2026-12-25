// Turning protection off for an account that lost records: what is left, cut
// loose from what is gone (without-lost.ts), goes back through the ordinary
// commit, under a receipt that says so. The person sees first what that
// changes, and only what they saw is sent.
import type { PreviewResult } from "@retrospend/api-contract";
import {
	SEALED_COLUMNS,
	SEALED_TABLES,
} from "@retrospend/api-contract/protection-inventory";
import {
	recordKey,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import { withSharedLinks } from "@retrospend/api-contract/protection-shared-links";
import type { SharedRow } from "@retrospend/api-contract/protection-shared-rows";
import {
	type Confirmed,
	digestOf,
	type FullRow,
	type Remaining,
} from "@retrospend/device-sync";
import { FIGURE_NOT_PLANNED_YET } from "@retrospend/domain/envelope/verdict";
import { diffSnapshots, type Snapshot } from "@retrospend/domain/figures/diff";
import {
	parseRateDefaults,
	preferredRateType,
} from "@retrospend/domain/rate-booking";
import { patient, resultOf, Stop } from "./switch";
import type { TurnResult } from "./turn";
import { everything, handBack, keptOnBy, type OffParts } from "./turn-off";
import { type Cut, cutLoose } from "./without-lost";

export interface WithoutParts extends OffParts {
	/** What this phone can still open (device-sync's remainingIn). */
	remaining(): Promise<Remaining>;
	/** The name of a default envelope that has to be made again. */
	defaultName: string;
}

/** What the person is shown before they say yes. */
export interface WithoutPreview {
	/** Of the rows that go back: the turn-off sends these, or stops. */
	digest: string;
	/** Records nobody here can open. */
	lost: number;
	/** More may be lost than that: the vault holds something back, or its head cannot be read. */
	isUnsure: boolean;
	/** Rows that go because one they belong to is lost. */
	along: number;
	/** Rows from an older copy. */
	older: number;
	losesBudget: boolean;
	losesSettings: boolean;
	/** Whether other phones can read the receipt. Without it each of them has to sign out to go on. */
	knowsPeriod: boolean;
	/** The figures that move and those that do not. One that cannot be read is in neither. */
	diff: PreviewResult;
}

/** The rows and what was done to them, or a stop: nothing is lost any more, something can still be settled, or nothing is left. */
async function cutRows(
	parts: WithoutParts,
): Promise<{ all: Remaining; cut: Cut; confirmed: Confirmed }> {
	const { store, host } = parts;
	const stop = await keptOnBy(parts);
	if (stop && !stop.result.without) throw stop;
	// What was missing came back: the ordinary turn-off does it.
	if (!stop && (await store.period.owed()).length === 0)
		throw new Stop("changed");
	const all = await parts.remaining();
	const own = (await host.rows.shared()).find(
		({ table, row }) => table === "User" && row.defaultRateTypes,
	);
	const userId = host.keys()?.userId;
	if (!userId) throw new Stop("failed", "locked");
	const saved = parseRateDefaults(own?.row.defaultRateTypes);
	const cut = cutLoose(all.rows, {
		userId,
		rateTypeOf: (currency) => preferredRateType(currency, saved) ?? "official",
		defaultName: parts.defaultName,
	});
	// A phone with the wrong keys looks like this too.
	if (cut.rows.every(({ table }) => table === "User"))
		throw new Stop("nothing_left");
	const digest = digestOf(host.crypto, cut.rows);
	return { all, cut, confirmed: { rows: cut.rows, digest, head: all.head } };
}

const FIGURES = ["netWorth", FIGURE_NOT_PLANNED_YET, "spent"];

/** The figures the server's own code reads over these rows. One it refuses is null, never 0. */
async function figuresOver(
	{ host }: WithoutParts,
	rows: readonly WireRecord[],
	plain: { shared: FullRow[]; rates: FullRow[] },
): Promise<Snapshot> {
	const links = rows.filter((r) => Object.hasOwn(SEALED_COLUMNS, r.table));
	const whole = rows.filter((r) => Object.hasOwn(SEALED_TABLES, r.table));
	const db = host.newDb();
	db.load(plain.rates);
	db.load(
		withSharedLinks(plain.shared as unknown as SharedRow[], links).map((r) => ({
			...r,
			id: String(r.row.id),
		})),
	);
	db.load(whole.map((r) => ({ ...r, id: recordKey(r).slice(1).join(" ") })));
	const outcome = await host.handlers.run(db, {
		route: ["figures", "read"],
		input: { ids: FIGURES.join(",") },
		at: new Date(host.now()).toISOString(),
		seed: "without",
		userId: host.keys()?.userId ?? "",
		timeZone: host.timeZone(),
	});
	const { figures } = (outcome.ok ? outcome.value : { figures: [] }) as {
		figures: { id: string; lines: { minor: number; currency: string }[] }[];
	};
	const read = new Map(figures.map(({ id, lines }) => [id, lines]));
	return new Map(FIGURES.map((id) => [id, read.get(id) ?? null]));
}

export async function previewWithout(
	given: WithoutParts,
): Promise<
	{ ok: true; preview: WithoutPreview } | Exclude<TurnResult, { ok: true }>
> {
	const parts = patient(given);
	const { host, store } = parts;
	try {
		await everything(parts);
		const { all, cut, confirmed } = await cutRows(parts);
		const [shared, rates] = await Promise.all([
			host.rows.shared(),
			host.rows.rates(),
		]);
		const before = await figuresOver(parts, all.rows, { shared, rates });
		const after = await figuresOver(parts, cut.rows, { shared, rates });
		const { changes, unchanged, unavailable } = diffSnapshots(before, after);
		// Named as lost, and what the app makes of older budgets is no figure of it.
		const isSaid = ({ id }: { id: string }) =>
			!(cut.losesBudget && id === FIGURE_NOT_PLANNED_YET);
		return {
			ok: true,
			preview: {
				digest: confirmed.digest,
				lost: all.lost,
				isUnsure: await store.isPartial(),
				along: Object.values(cut.along).reduce((sum, n) => sum + n, 0),
				older: all.older,
				losesBudget: cut.losesBudget,
				losesSettings: cut.madeAgain.includes("User"),
				knowsPeriod: (await store.period.known()) !== null,
				diff: {
					changes: changes.filter(isSaid),
					unchanged: unchanged
						.filter(isSaid)
						.map(({ id, value }) => ({ id, lines: [...value] })),
					unavailable: unavailable.filter(isSaid),
				} as PreviewResult,
			},
		};
	} catch (error) {
		return resultOf(error);
	}
}

/** `seen`: the digest of the preview the person said yes to. */
export function turnOffWithout(
	given: WithoutParts,
	seen: string,
): Promise<TurnResult> {
	const parts = patient(given);
	return handBack(parts, {
		async take() {
			const { confirmed } = await cutRows(parts);
			if (confirmed.digest !== seen) throw new Stop("changed");
			return confirmed;
		},
		receipt: () => parts.store.period.receiptWithout(),
		how: { without: true },
	});
}
