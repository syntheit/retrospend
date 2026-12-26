import type { RetrospendClient } from "@retrospend/api-client";
import type { KeptChoiceDetail } from "@retrospend/device-server";
import type { WriteBody } from "@retrospend/engine/device";
import { deviceWrites } from "@/data/deviceWrites";
import { failureOf, isStale, saidOf } from "@/lib/failure";
import { type PendingWrite, sentBody } from "./draft";

// "What this changes" (R30): the server's dry run of the same write that Save
// makes, so the preview equals the result. This file asks for it and orders
// what comes back; the words and the money formatting are the screen's.

export type PreviewDto = Awaited<
	ReturnType<RetrospendClient["income"]["previewCreate"]>
>;

export type PreviewState =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "ready"; diff: PreviewDto }
	/** The server could not be reached: the write will wait on the phone. */
	| { status: "offline" }
	/** The server refused the dry run: no rate for the currency, a field it rejects, or a row that changed since it was read (`changed`). */
	| {
			status: "refused";
			reason: "missingRate" | "split" | "busy" | "unread" | "changed" | "other";
			currency: string;
	  };

/** No answer for this long reads as offline; Save then waits on the phone. */
const PREVIEW_TIMEOUT_MS = 8000;

type CallOptions = { signal: AbortSignal };

function dryRun(
	api: RetrospendClient,
	write: PendingWrite,
	options: CallOptions,
): Promise<PreviewDto> {
	const body = sentBody(write);
	switch (write.entity) {
		case "expenses":
			return write.kind === "update"
				? api.expenses.previewUpdate(
						body as Parameters<typeof api.expenses.previewUpdate>[0],
						options,
					)
				: api.expenses.previewCreate(
						body as Parameters<typeof api.expenses.previewCreate>[0],
						options,
					);
		case "shared-expenses":
			return write.kind === "update"
				? api["shared-expenses"].previewUpdate(
						body as Parameters<
							(typeof api)["shared-expenses"]["previewUpdate"]
						>[0],
						options,
					)
				: api["shared-expenses"].previewCreate(
						body as Parameters<
							(typeof api)["shared-expenses"]["previewCreate"]
						>[0],
						options,
					);
		case "transfers":
			return api.transfers.previewCreate(
				body as Parameters<typeof api.transfers.previewCreate>[0],
				options,
			);
		case "income":
			return api.income.previewCreate(
				body as Parameters<typeof api.income.previewCreate>[0],
				options,
			);
	}
}

/**
 * Why the server refused the dry run. A custom split it will not take is the
 * parts not adding up to the total: the server checks that, the phone never does.
 */
function refusal(
	write: PendingWrite,
	code: string | undefined,
): "missingRate" | "split" | "changed" | "other" {
	if (code === "missing_rate") return "missingRate";
	if (isStale({ code })) return "changed";
	const custom =
		write.entity === "shared-expenses" &&
		write.body.splitMode !== undefined &&
		write.body.splitMode !== "EQUAL" &&
		Array.isArray(write.body.splitWith);
	return code === "bad_request" && custom ? "split" : "other";
}

/**
 * A thrown error that never reached the server (no status), or a 401, which is
 * the session ending: the write waits on the phone for a connection or the
 * next sign in. The one owner of what "offline" means for a dry run.
 */
export function isOfflineError(error: unknown): boolean {
	const { status } = (error ?? {}) as { status?: number };
	return status === undefined || status === 401;
}

export async function fetchPreview(
	api: RetrospendClient,
	write: PendingWrite,
): Promise<PreviewState> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), PREVIEW_TIMEOUT_MS);
	const options = { signal: timeout.signal };
	try {
		const diff = await dryRun(api, write, options);
		// Dev flag: the device's own preview is held against this one. It shows
		// nothing and never waits: the screen keeps the server's figures, and
		// offline stays offline (no device preview stands in for the server's).
		if (write.entity === "expenses")
			void deviceWrites(api)
				?.comparePreview(
					{
						kind: write.kind === "update" ? "update" : "create",
						body: write.body as unknown as WriteBody,
					},
					diff,
				)
				.catch(() => undefined);
		return { status: "ready", diff };
	} catch (error) {
		// A thrown error without a status never reached the server. A 401 is the
		// session ending; the write waits on the phone for the next sign in.
		const { code } = (error ?? {}) as { code?: string };
		if (isOfflineError(error)) return { status: "offline" };
		return {
			status: "refused",
			reason: saidOf(failureOf(error)) || refusal(write, code),
			currency: String(write.body.currency ?? ""),
		};
	} finally {
		clearTimeout(timer);
	}
}

type Money = { minor: number; currency: string };

/** One person whose share of a split expense the edit changes. */
export interface ShareLine {
	key: string;
	name: string;
	/** The caller: shown as "You". */
	you: boolean;
	/** Null: they join the expense with this edit. */
	before: Money | null;
	/** Null: they leave it. */
	after: Money | null;
}

/**
 * Whose share a split-expense edit moves, from the same dry run as the
 * figures (the server's detail of PUT /shared-expenses/{id}). People whose
 * share stays the same are left out; an empty list means no share moves.
 * Null for any other write.
 */
export function sharesOf(diff: PreviewDto): ShareLine[] | null {
	const detail = diff.detail as { kind?: string; shares?: unknown } | undefined;
	if (detail?.kind !== "sharedExpense.update" || !Array.isArray(detail.shares))
		return null;
	const same = (a: Money | null, b: Money | null) =>
		a !== null &&
		b !== null &&
		a.minor === b.minor &&
		a.currency === b.currency;
	return (
		detail.shares as {
			type: string;
			id: string;
			name: string;
			you?: boolean;
			before: Money | null;
			after: Money | null;
		}[]
	)
		.filter((s) => !same(s.before, s.after))
		.map((s) => ({
			key: `${s.type}:${s.id}`,
			name: s.name,
			you: s.you === true,
			before: s.before,
			after: s.after,
		}))
		.sort((a, b) => Number(b.you) - Number(a.you));
}

/** An account or envelope a kept choice moves, by name. */
export interface PlaceLine {
	key: string;
	name: string;
	/** An envelope's month, when it is not the current one. */
	month?: number;
	before: Money;
	after: Money;
}

/** The accounts and envelopes a kept choice moves (device-server's preview). Empty for any other write, whose own form names them. */
export function placesOf(diff: PreviewDto): {
	accounts: PlaceLine[];
	envelopes: PlaceLine[];
} {
	if (diff.detail?.kind !== "sync.keep") return { accounts: [], envelopes: [] };
	const { result } = diff.detail as unknown as KeptChoiceDetail;
	return {
		accounts: result.accounts.map(({ accountId, ...line }) => ({
			key: accountId,
			...line,
		})),
		envelopes: result.envelopes.map(({ id, ...line }) => ({
			key: id,
			...line,
		})),
	};
}

/** One person's share of a new split, as the server splits it. */
export interface SplitShare {
	/** The person key, `<type>:<id>`. */
	key: string;
	share: Money;
}

/**
 * Each person's share of a split being added, from the same dry run as the
 * figures (the server's detail of POST /shared-expenses). The client never
 * splits an amount itself. Null for any other write.
 */
export function splitSharesOf(diff: PreviewDto): SplitShare[] | null {
	const detail = diff.detail as { kind?: string; shares?: unknown } | undefined;
	if (detail?.kind !== "sharedExpense.create" || !Array.isArray(detail.shares))
		return null;
	return (
		detail.shares as { type: string; id: string; after: Money | null }[]
	).flatMap((s) =>
		s.after ? [{ key: `${s.type}:${s.id}`, share: s.after }] : [],
	);
}

/**
 * Each person's share as the server's dry run of this write leaves it, by
 * person key: for a split being added or edited. Null for any other write.
 */
export function sharesAfter(diff: PreviewDto): Map<string, Money> | null {
	const detail = diff.detail as { kind?: string; shares?: unknown } | undefined;
	if (
		(detail?.kind !== "sharedExpense.create" &&
			detail?.kind !== "sharedExpense.update") ||
		!Array.isArray(detail.shares)
	)
		return null;
	return new Map(
		(
			detail.shares as { type: string; id: string; after: Money | null }[]
		).flatMap((s) =>
			s.after ? [[`${s.type}:${s.id}`, s.after] as const] : [],
		),
	);
}

export interface PlanView {
	/** Why Use my plan could not run, when it did not. */
	reason: "no_envelope_budget" | "other_currency" | null;
	lines: { envelopeId: string; amount: { minor: number; currency: string } }[];
	/** What stays Not planned yet. */
	rest: { minor: number; currency: string } | null;
	applied: boolean;
}

/**
 * What Use my plan would assign, from the same dry run as the figures
 * (R30: the preview equals the result). Null for a write with no plan to
 * show, or when the person did not ask for it.
 */
export function planOf(diff: PreviewDto): PlanView | null {
	const detail = diff.detail as
		| { kind?: string; plan?: Record<string, unknown> }
		| undefined;
	const plan = detail?.kind === "income.add" ? detail.plan : undefined;
	if (!plan || plan.reason === "not_requested") return null;
	const reason = plan.reason;
	return {
		applied: plan.applied === true,
		reason:
			reason === "no_envelope_budget" || reason === "other_currency"
				? reason
				: null,
		lines: ((plan.lines as PlanView["lines"] | undefined) ?? []).map((l) => ({
			envelopeId: l.envelopeId,
			amount: l.amount,
		})),
		rest: (plan.rest as PlanView["rest"]) ?? null,
	};
}

/** The order places are listed in, as on the web. */
const ORDER = [
	"accounts.balance",
	"notTracked",
	"owed.owedToYou",
	"owed.youOwe",
	"envelope.left",
	"budget.notPlannedYet",
	"budget.leftToSpend",
	"spent",
	"netWorth",
];
/** Net worth parts, and the home spending the web leads its spending line with. */
const HIDDEN = /^(netWorthChange\.|glance\.spent$)/;
/** Budget figures that read nothing on both sides: no envelope budget, not unknown. */
const BUDGET = /^budget\./;

const rank = (id: string) => {
	const i = ORDER.indexOf(id);
	return i < 0 ? ORDER.length : i;
};

export interface ChangeLine {
	key: string;
	figure: string;
	delta: { minor: number; currency: string };
	after: { minor: number; currency: string } | null;
	/** A total converted at reference rates: an estimate, shown with the approximate mark. */
	approx: boolean;
}

export interface ChangeLines {
	/** Places that move, before to after. */
	moved: ChangeLine[];
	/** Places the dry run checked and found unchanged. */
	stays: string[];
	/** Places that could not be read (a missing rate). */
	unknown: string[];
}

/** Percent lines belong to figures these writes never touch; money only. */
const isMoney = (line: { currency: string }) => line.currency !== "%";

export function changeLines(diff: PreviewDto): ChangeLines {
	const moved = diff.changes
		.filter((c) => !HIDDEN.test(c.id) && isMoney(c.delta))
		.slice()
		.sort((a, b) => rank(a.id) - rank(b.id))
		.map((c) => ({
			key: `${c.id}-${c.currency}`,
			figure: c.id,
			delta: c.delta,
			after: c.after,
			approx: c.approx === true,
		}));
	const movedIds = new Set(moved.map((m) => m.figure));
	const stays = diff.unchanged
		.map((u) => (u.id === "accounts.balance" ? "accounts" : u.id))
		.filter((id) => !HIDDEN.test(id) && !movedIds.has(id));
	const unknown = diff.unavailable
		.filter(
			(u) =>
				!HIDDEN.test(u.id) &&
				!(BUDGET.test(u.id) && u.before == null && u.after == null),
		)
		.map((u) => u.id);
	return { moved, stays: [...new Set(stays)], unknown };
}

/** All the block says of a dry run: two that agree here read the same. */
export function shownOf(diff: PreviewDto) {
	const lines = changeLines(diff);
	const places = placesOf(diff);
	// Their sum says nothing once each account is named.
	const moved = lines.moved.filter(
		(l) => !places.accounts.length || l.figure !== "accounts.balance",
	);
	return { ...lines, moved, places, shares: sharesOf(diff) };
}
