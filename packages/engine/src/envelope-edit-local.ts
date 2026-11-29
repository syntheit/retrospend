/**
 * envelope.setTarget and envelope.updateEnvelope (rename and regroup only) on
 * the device: the server's writes (src/server/services/envelope/target.service.ts,
 * crud.service.ts) over the store, in the server's order:
 *
 *   the v1 body (contract schema, then the digits the currency has),
 *   the book (NO_BOOK), the envelope's version and the change id (ID_REUSED
 *   before ENVELOPE_CHANGED, only when the caller names the version it read),
 *   then the state checks (the envelope is there and not archived, the rules
 *   of what a target may be, the group), then the change id again, then rows.
 *
 * Every rule is the domain's (envelope/target-columns, envelope/movement,
 * envelope/envelope-version); this file reads the device's rows, writes the
 * row the domain's columns built and answers as the server does. It decides
 * nothing about a target.
 *
 * - The version is a placeholder (envelope-version-local.ts) until the server's
 *   answer names one. The version a caller checks (`expectedVersion`) is read
 *   from the rows this write sees; what an unsent edit sends is the base the
 *   booking layer works out (device/envelope-book.ts), never that placeholder.
 * - A change id is used once. The device has no change log, so the ids the
 *   caller knows are used (`usedIds`: the outbox and acked lists) stand in for
 *   it, and a retry of an edit that landed is a pull's to show.
 * - Left to the server: a category change (MovementOnlineError-like
 *   EnvelopeOnlineError "categories"), and a bill that follows a template or a
 *   debt this device does not hold ("reference_unknown": the server is the one
 *   that can say it is not there).
 * - `targetStartMonth` is written as the device's current month; the server
 *   writes its own at send, so the write compare leaves it out
 *   (write-parity-envelope.ts). A regroup's sort order is the same rule (last
 *   in the book), also the server's call at send.
 * - A refusal is the domain's EnvelopeError (its code and its words); a body
 *   the route's schema refuses is a MovementBodyError. Nothing is written for
 *   either.
 *
 * Run through LocalDb.write or LocalDb.preview.
 */
import {
	setTargetInputSchema,
	updateEnvelopeInputSchema,
} from "@retrospend/api-contract/budget";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { checkEnvelope } from "@retrospend/domain/envelope/movement";
import {
	checkTargetEnvelope,
	checkTargetReferences,
	checkTargetShape,
	leftoverDefault,
	NO_TARGET,
	type TargetInputShape,
	targetColumnValues,
} from "@retrospend/domain/envelope/target-columns";
import type { Minor } from "@retrospend/domain/envelope/types";
import { dec } from "@retrospend/domain/precise-decimal";
import type { EnvelopeRow } from "./book-rows";
import { withLocalEnvelopeVersion } from "./envelope-version-local";
import { SYNC_FIRST } from "./expense-write-local";
import type { WriteFn } from "./local-db";
import {
	amountCurrency,
	type MovementMoment,
	minorOf,
	type Parsed,
	parseBody,
	stateOf,
} from "./movement-kit";
import type { DeviceMovementState } from "./movement-snapshot";
import { InvalidInputError } from "./port";
import type { Repos } from "./repos";

export const ENVELOPE_SET_TARGET = "envelope.setTarget";
export const ENVELOPE_UPDATE = "envelope.updateEnvelope";

/**
 * The outbox entity of each kind of envelope edit. They differ because the
 * queue treats them differently: a rename or a regroup moves no figure, so
 * movements never wait behind one (its entity is in LEAVES_BUDGET_ALONE,
 * device/movement-gate.ts); a target can change how a month closes, so a
 * movement waits behind a queued one.
 */
export const ENVELOPE_TARGET_ENTITY = "envelopeTarget";
export const ENVELOPE_UPDATE_ENTITY = "envelopeUpdate";

const LANE = "envelope:";

/** The `targetId` of every edit of one envelope: they send in order, each on the version the one before named, and a parked one holds the later ones. */
export const envelopeLane = (envelopeId: string): string =>
	`${LANE}${envelopeId}`;

/** The envelope a lane (`targetId`) names, or null for any other target. */
export const envelopeLaneOf = (targetId: string): string | null =>
	targetId.startsWith(LANE) ? targetId.slice(LANE.length) : null;

/** The v1 body of set-target (setTargetInputSchema): amounts as decimal text. */
export type SetTargetBody = Parsed<typeof setTargetInputSchema>;
/** The v1 body of an envelope update (updateEnvelopeInputSchema). */
export type UpdateEnvelopeBody = Parsed<typeof updateEnvelopeInputSchema>;

/** The person, the instant and the change ids already in use. */
export interface EnvelopeEditMoment extends MovementMoment {
	/** Client ids of the edits the device knows were used (queued or sent): a repeat is ID_REUSED, as the server's change log makes it. */
	readonly usedIds?: ReadonlySet<string>;
}

export type SetTargetInput = SetTargetBody & EnvelopeEditMoment;
export type UpdateEnvelopeInput = UpdateEnvelopeBody & EnvelopeEditMoment;

/** Why an envelope edit is left to the server, as a code the phone can map. */
export type EnvelopeOnlineReason =
	/** The edit changes the categories an envelope covers: only the server moves links. */
	| "categories"
	/** A bill follows a recurring expense or a debt this device does not hold. */
	| "reference_unknown";

export const ENVELOPE_ONLINE = "This envelope edit is handled online";

/** The write leaves this edit to the server; nothing was written. */
export class EnvelopeOnlineError extends InvalidInputError {
	constructor(readonly reason: EnvelopeOnlineReason) {
		super(ENVELOPE_ONLINE);
	}
}

/**
 * The envelope the device holds has no version (a row an older build pulled,
 * before the server sent one): an edit would go out unguarded and overwrite
 * another device's change. Refused, never booked on a guess; a pull brings
 * the version.
 */
export class EnvelopeVersionUnknownError extends InvalidInputError {
	constructor() {
		super(SYNC_FIRST);
	}
}

/** One money amount of an answer. */
export interface EditMoney {
	readonly minor: Minor;
	readonly currency: string;
}

/** An envelope's target columns as the answer reports them (the contract's targetSnapshotSchema). */
export interface TargetSnapshotRows {
	readonly kind: string;
	readonly targetAmount: string | null;
	readonly targetCurrency: string | null;
	readonly targetMode: string;
	readonly targetCadence: string;
	readonly targetMonthlyAmount: string | null;
	readonly targetDueDate: string | null;
	readonly targetRepeat: string | null;
	readonly targetTemplateId: string | null;
	readonly targetLiabilityId: string | null;
	readonly targetStartMonth: number | null;
}

/** What set-target answers: the v1 `SetTargetResult` (setTargetResultSchema). */
export interface SetTargetAnswerRows {
	readonly changeId: string;
	readonly envelopeId: string;
	readonly target: TargetSnapshotRows;
	readonly previous: TargetSnapshotRows;
	readonly typed: EditMoney | null;
	readonly inBook: EditMoney | null;
	readonly incomplete: boolean;
	/** The placeholder version the row now has; the server's answer names the real one. */
	readonly version: number;
}

/** What an update answers: the v1 `UpdateEnvelopeResult` (updateEnvelopeResultSchema); no links move, so no movement rows. */
export interface UpdateAnswerRows {
	readonly movements: readonly never[];
	readonly envelopes: readonly never[];
	readonly toAssign: { readonly before: EditMoney; readonly after: EditMoney };
	readonly changeId: string;
	readonly routed: readonly never[];
	readonly envelopeId: string;
	readonly renamed: { readonly from: string; readonly to: string } | null;
	readonly group: {
		readonly from: string | null;
		readonly to: string | null;
	} | null;
	readonly left: readonly {
		readonly id: string;
		readonly before: EditMoney;
		readonly after: EditMoney;
	}[];
	readonly version: number;
}

const ID_REUSED_MESSAGE = "that id was already used for another change";

const assertNewChange = (used: ReadonlySet<string> | undefined, id: string) => {
	if (used?.has(id)) throw new EnvelopeError("ID_REUSED", ID_REUSED_MESSAGE);
};

/**
 * The first check of an edit that names the version it read (guardVersion): a
 * change id already used answers first, then another version is
 * ENVELOPE_CHANGED. Nothing is checked without `expected`, or for an envelope
 * the book does not hold (its own not-found follows).
 */
function guardVersion(
	env: EnvelopeRow | undefined,
	changeId: string,
	expected: number | undefined,
	used: ReadonlySet<string> | undefined,
) {
	if (!env) return;
	if (!Number.isInteger(env.version)) throw new EnvelopeVersionUnknownError();
	if (expected === undefined) return;
	assertNewChange(used, changeId);
	if (env.version !== expected)
		throw new EnvelopeError(
			"ENVELOPE_CHANGED",
			"this envelope changed since you read it",
		);
}

/** The envelope of the book, or undefined. */
const envelopeOf = (r: Repos, bookId: string, id: string) => {
	const env = r.envelopes.get(id);
	return env?.bookId === bookId ? env : undefined;
};

/** A decimal as the server's snapshot spells it (`Decimal.toString()`: no trailing zeros). */
const decimalText = (v: string | null) => (v === null ? null : dec(v).toString());

/** The target columns of an envelope as the answer reports them (the server's snapshotOf). */
export function targetSnapshotOf(e: EnvelopeRow): TargetSnapshotRows {
	return {
		kind: e.kind,
		targetAmount: decimalText(e.targetAmount),
		targetCurrency: e.targetCurrency,
		targetMode: e.targetMode,
		targetCadence: e.targetCadence,
		targetMonthlyAmount: decimalText(e.targetMonthlyAmount),
		targetDueDate: e.targetDueDate?.toISOString().slice(0, 10) ?? null,
		targetRepeat: e.targetRepeat,
		targetTemplateId: e.targetTemplateId,
		targetLiabilityId: e.targetLiabilityId,
		targetStartMonth: e.targetStartMonth,
	};
}

/**
 * The body's target with its amounts as minor units, the way the server's text
 * conversion reads them: each `amount` and `monthly` in the currency of the
 * target they sit in (else the book's), a digit beyond that currency's
 * decimals refused (the route's 400, naming the key), in the order the keys
 * come. A target of the contract's shape has no other amount.
 */
function shapeOf(
	target: SetTargetBody["target"],
	bookCurrency: string,
): TargetInputShape | null {
	if (target === null) return null;
	const here = "currency" in target && target.currency ? target.currency : bookCurrency;
	const minors: { amount?: Minor; monthly?: Minor } = {};
	for (const [key, value] of Object.entries(target))
		if ((key === "amount" || key === "monthly") && typeof value === "string")
			minors[key] = minorOf(value, here, key);
	switch (target.kind) {
		case "MONTHLY":
			return {
				kind: "MONTHLY",
				amountMinor: minors.amount as Minor,
				mode: target.mode,
				cadence: target.cadence,
				currency: target.currency,
			};
		case "BILL":
			return {
				kind: "BILL",
				amountMinor: minors.amount as Minor,
				dueDate: target.dueDate,
				repeat: target.repeat,
				currency: target.currency,
			};
		case "BILL_TEMPLATE":
			return { kind: "BILL_TEMPLATE", templateId: target.templateId };
		case "BILL_LIABILITY":
			return { kind: "BILL_LIABILITY", liabilityId: target.liabilityId };
		case "SAVINGS":
			return {
				kind: "SAVINGS",
				amountMinor: minors.amount,
				dueDate: target.dueDate,
				monthlyMinor: minors.monthly,
				currency: target.currency,
			};
	}
}

/**
 * The amount as typed, in its own currency (the server's typedOf): targets that
 * follow a template or a debt have none of their own, and a savings goal may
 * have no amount.
 */
function typedOf(target: TargetInputShape | null, bookCurrency: string) {
	if (!target || target.kind === "BILL_TEMPLATE" || target.kind === "BILL_LIABILITY")
		return null;
	return target.amountMinor === undefined
		? null
		: { minor: target.amountMinor, currency: target.currency ?? bookCurrency };
}

/**
 * The template and the debt a bill target follows, read from the rows the
 * write sees (the overlay holds the device's own unsent creates). A row the
 * device does not hold is the server's to judge: EnvelopeOnlineError, never a
 * refusal made on a guess.
 */
function referencesOf(r: Repos, target: TargetInputShape | null) {
	if (target?.kind === "BILL_LIABILITY") {
		const account = r.accounts.get(target.liabilityId)?.account;
		if (!account) throw new EnvelopeOnlineError("reference_unknown");
		return { liability: { type: account.type }, template: null };
	}
	if (target?.kind === "BILL_TEMPLATE") {
		const template = r.recurringTemplates.get(target.templateId);
		if (!template) throw new EnvelopeOnlineError("reference_unknown");
		return {
			liability: null,
			template: { direction: template.direction, frequency: template.frequency },
		};
	}
	return { liability: null, template: null };
}

const money = (state: DeviceMovementState, minor: Minor): EditMoney => ({
	minor,
	currency: state.snapshot.currency,
});

export function setEnvelopeTarget(
	input: SetTargetInput,
): WriteFn<SetTargetAnswerRows> {
	return async (r) => {
		const body = parseBody(setTargetInputSchema, input);
		const book = amountCurrency(r);
		const target = shapeOf(body.target, book);
		const who: MovementMoment = { now: input.now, userId: input.userId };
		const state = await stateOf(r, who);
		const env = envelopeOf(r, state.bookId, body.envelopeId);
		guardVersion(env, body.id, body.expectedVersion, input.usedIds);
		checkEnvelope(body.envelopeId, state.snapshot);
		if (!env) throw new EnvelopeError("NOT_FOUND", "no such envelope");
		const H = state.snapshot.currency;
		checkTargetEnvelope(env, state.defaultEnvelopeId, body.kind);
		checkTargetShape(body.kind, target);
		checkTargetReferences(target, referencesOf(r, target));
		assertNewChange(input.usedIds, body.id);
		// Stored rules only count on Monthly envelopes, so entering Monthly takes the style's default.
		const entersMonthly = body.kind === "MONTHLY" && env.kind !== "MONTHLY";
		const columns = {
			...NO_TARGET,
			...targetColumnValues(target ?? undefined, H, state.snapshot.current),
		};
		const next = withLocalEnvelopeVersion(
			env,
			{
				...env,
				kind: body.kind,
				targetAmount: columns.targetAmount ?? null,
				targetMode: columns.targetMode,
				targetCadence: columns.targetCadence,
				targetMonthlyAmount: columns.targetMonthlyAmount ?? null,
				targetCurrency: columns.targetCurrency ?? null,
				targetDueDate: columns.targetDueDate ?? null,
				targetRepeat: columns.targetRepeat ?? null,
				targetStartMonth: columns.targetStartMonth ?? null,
				targetTemplateId: columns.targetTemplateId ?? null,
				targetLiabilityId: columns.targetLiabilityId ?? null,
				...(entersMonthly
					? {
							leftoverRule: leftoverDefault(state.style),
							leftoverSweepToId: null,
						}
					: {}),
			},
			false,
		);
		r.envelopes.update(next);
		const after = await stateOf(r, who);
		const view = after.targets.get(env.id);
		return {
			changeId: body.id,
			envelopeId: env.id,
			target: targetSnapshotOf(next),
			previous: targetSnapshotOf(env),
			typed: typedOf(target, H),
			inBook:
				view?.inBook === null || view === undefined
					? null
					: money(state, view.inBook),
			incomplete: view?.incomplete ?? false,
			version: next.version,
		};
	};
}

/** The sort order the next envelope of the book takes: after every one it holds. */
const nextOrder = (r: Repos, bookId: string) =>
	r.envelopes
		.list()
		.filter((e) => e.bookId === bookId)
		.reduce((m, e) => Math.max(m, e.sortOrder), -1) + 1;

export function updateEnvelope(
	input: UpdateEnvelopeInput,
): WriteFn<UpdateAnswerRows> {
	return async (r) => {
		const body = parseBody(updateEnvelopeInputSchema, input);
		// Links move on the server only.
		if (body.categoryIds !== undefined)
			throw new EnvelopeOnlineError("categories");
		const who: MovementMoment = { now: input.now, userId: input.userId };
		const state = await stateOf(r, who);
		const env = envelopeOf(r, state.bookId, body.envelopeId);
		guardVersion(env, body.id, body.expectedVersion, input.usedIds);
		checkEnvelope(body.envelopeId, state.snapshot);
		if (!env) throw new EnvelopeError("NOT_FOUND", "no such envelope");
		const regroup = body.groupId !== undefined && body.groupId !== env.groupId;
		// A name that is present is a rename: the stored name is never compared (the M3 rule).
		const rename = body.name !== undefined;
		if (
			body.groupId !== undefined &&
			body.groupId !== null &&
			!r.envelopes.groups(state.bookId).some((g) => g.id === body.groupId)
		)
			throw new EnvelopeError("NOT_FOUND", "no such group");
		assertNewChange(input.usedIds, body.id);
		let version = env.version;
		if (rename || regroup) {
			const next = withLocalEnvelopeVersion(
				env,
				{
					...env,
					...(rename ? { name: body.name as string } : {}),
					...(regroup
						? {
								groupId: body.groupId as string | null,
								sortOrder: nextOrder(r, state.bookId),
							}
						: {}),
				},
				rename,
			);
			r.envelopes.update(next);
			version = next.version;
		}
		const after = await stateOf(r, who);
		const month = state.snapshot.current;
		const touched = [...new Set([env.id, state.defaultEnvelopeId])];
		return {
			movements: [],
			envelopes: [],
			toAssign: {
				before: money(state, state.toAssign),
				after: money(after, after.toAssign),
			},
			changeId: body.id,
			routed: [],
			envelopeId: env.id,
			renamed: rename ? { from: env.name, to: body.name as string } : null,
			group: regroup
				? { from: env.groupId, to: body.groupId as string | null }
				: null,
			left: touched.map((id) => ({
				id,
				before: money(state, state.snapshot.left(id, month)),
				after: money(after, after.snapshot.left(id, month)),
			})),
			version,
		};
	};
}
