/**
 * The ids a sealed row names where no foreign key says so: inside a JSON
 * column, in a list, or in a plain text column. The inventory's `refs` cover
 * the rest. A row can come back from a client, and code that reads it later
 * trusts these ids as it trusts the row, so turning protection off refuses one
 * that is another person's (own-rows.ts), unless it is `history`, and each
 * reader that writes by one asks again whose it is (`reader` says which, and how).
 * A phone asks the same list which rows still use one it is about to take out
 * (device-sync, namers.ts).
 *
 * src/server/services/protection/row-ids.test.ts walks the inventory and the readers' own schemas: a new JSON
 * column, a new key inside one, or a new id column fails until it is listed
 * here, or in OPAQUE with a reason.
 */
import type { RecordModel, SealedModel } from "./inventory";
import type { WireRow } from "./row-wire";

export type IdTarget = SealedModel | "ProjectParticipant";

/**
 * Path inside the column to the models an id there may name. `[]` is every item of a
 * list, `{}` every key of an object, `*` every value of one; "" is the column
 * itself. A path that meets another shape finds nothing: a strict reader
 * refuses that shape.
 */
type Paths = Readonly<Record<string, IdTarget | readonly IdTarget[]>>;

export interface RowIds {
	readonly paths: Paths;
	/** Who reads the ids, and what keeps a foreign one harmless there. */
	readonly reader: string;
	/**
	 * A record of what was, which no screen can change: another person's id in it
	 * never refuses a switch, or an account whose budget once named one could
	 * never turn protection on. Its reader has to be safe with any id.
	 */
	readonly history?: true;
	/**
	 * How the rows it names are shown, sorted or filled in first. It says nothing
	 * of a row that is gone and holds again once that is back, so a row is not in
	 * use because one of these names it.
	 */
	readonly preference?: true;
	/**
	 * What the app's own undo of one step writes back or takes out. It holds on to
	 * no row: when one it names is gone, that undo refuses cleanly or passes over
	 * it (envelope/undo-copies-gone.pg.test.ts), and never writes a figure. The
	 * ids are written again, so they refuse a switch like any other.
	 */
	readonly undoCopy?: true;
}

const TARGET: Paths = {
	"target.targetTemplateId": "RecurringTemplate",
	"target.targetLiabilityId": "AssetAccount",
};
const DRAFT =
	"envelope/draft.service.ts: checkEnvelope before a move is written; the rest only counts in the person's own preview";
const CLOSE =
	"envelope/close-rows.ts: compared with the ids of the person's own book, never looked up";

/** By `Model.column`. */
export const ROW_IDS: Readonly<Record<string, RowIds>> = {
	"User.defaultAccounts": {
		preference: true,
		paths: { "*": "AssetAccount" },
		reader:
			"accounts/defaults.ts: a prefill; the entry's own write checks the account",
	},
	"BudgetBook.styleUndo": {
		undoCopy: true,
		paths: {
			"previous.rules[].envelopeId": "Envelope",
			adjustmentId: "Expense",
		},
		reader:
			"envelope/style.service.ts revertStyle: the book's own envelopes, and removeAdjustment asks for the person's own row",
	},
	"BudgetBook.leftProjects": {
		paths: { "months.*.*": "Envelope", "seen.*.envelopeId": "Envelope" },
		reader: CLOSE,
	},
	"BudgetBook.legacyHiddenIds": {
		preference: true,
		paths: { "[]": "Expense" },
		reader:
			"envelope/hidden-rows.ts and legacy-migrate.batch.ts: an update under the person's row-level security",
	},
	"BudgetMovement.ruleId": {
		paths: { "": "IncomeRule" },
		reader:
			"envelope/envelope-export.ts: written to the person's own export, never looked up",
	},
	"BudgetDraft.lines": {
		paths: { "[].envelopeId": "Envelope" },
		reader:
			"envelope/draft.service.ts and planning.ts: only envelopes of the month view are funded",
	},
	"BudgetDraft.moves": {
		paths: { "[].from": "Envelope", "[].to": "Envelope" },
		reader: DRAFT,
	},
	"BudgetDraft.expectedIn": {
		paths: {
			"[].templateId": "RecurringTemplate",
			"[].categoryId": "Category",
		},
		reader: DRAFT,
	},
	"BudgetDraft.pretend": {
		paths: { "[].categoryId": "Category", "[].envelopeId": "Envelope" },
		reader: DRAFT,
	},
	"BudgetDraft.supersedesId": {
		paths: { "": "BudgetDraft" },
		reader:
			"envelope/draft.service.ts: the draft it brings back is found under the person's row-level security",
	},
	"Envelope.limitUndo": {
		undoCopy: true,
		paths: {
			"previousTarget.targetTemplateId": "RecurringTemplate",
			"previousTarget.targetLiabilityId": "AssetAccount",
			"leftover.sweepToId": "Envelope",
			movementId: "BudgetMovement",
		},
		reader:
			"envelope/limits.service.ts revertLimit: assertOwnTarget; the row and the sweep envelope are looked up in the person's own book",
	},
	"EnvelopeChange.envelopeId": {
		undoCopy: true,
		paths: { "": "Envelope" },
		reader: "envelope/change-undo.service.ts undoChange: requireOwnBefore",
	},
	"EnvelopeChange.before": {
		history: true,
		paths: {
			"links[].categoryId": "Category",
			"links[].from": "Envelope",
			"links[].to": "Envelope",
			"movementIds[]": "BudgetMovement",
			"groupId.from": "EnvelopeGroup",
			...TARGET,
			leftoverSweepToId: "Envelope",
			"sources[]": "Envelope",
			"rules[].id": "IncomeRule",
			"rules[].from": "Envelope",
			"routes[]": "ProjectParticipant",
			"routes[].id": "ProjectParticipant",
			"routes[].from": "Envelope",
			"sweeps[].envelopeId": "Envelope",
			"sweeps[].from": "Envelope",
			"groupMains[]": "EnvelopeGroup",
			"groupMains[].groupId": "EnvelopeGroup",
			"groupMains[].from": "Envelope",
			payoffFrom: "Envelope",
			expenseId: "Expense",
			adjustmentId: "Expense",
		},
		reader:
			"envelope/change-undo.service.ts undoChange: requireOwnBefore for the envelopes and groups it writes, the book in the WHERE of the ones it looks up, restoreLinks for categories, the person's own membership in the WHERE of a route, assertOwnTarget, and row-level security for rules, movements and expenses",
	},
	"IncomeRule.matchValue": {
		// Also a currency code, which no row has as its id.
		paths: { "": ["Category", "RecurringTemplate"] },
		reader: "envelope/rules.ts: compared with the person's own money in",
	},
	"IncomeRuleRun.expenseId": {
		paths: { "": "Expense" },
		reader:
			"envelope/rule.service.ts: read under the person's row-level security",
	},
	"IncomeRuleRun.record": {
		paths: {
			"rules[].id": "IncomeRule",
			"rules[].envelopeId": "Envelope",
			"net[].ruleId": "IncomeRule",
			"net[].envelopeId": "Envelope",
		},
		reader:
			"envelope/rule.service.ts: liveOnly keeps the book's own envelopes, and a movement's foreign key names the book",
	},
	"MonthClose.summary": {
		history: true,
		paths: {
			"envelopes[].id": "Envelope",
			"envelopes[].sweepToId": "Envelope",
			"links.{}": "Category",
			"links.*": "Envelope",
			"projects.*": "Envelope",
		},
		reader: CLOSE,
	},
	"MonthClose.checkpoint": {
		history: true,
		paths: {
			"carry.{}": "Envelope",
			"missingRates[].rowId": "Expense",
			"approximate[].rowId": "Expense",
		},
		reader: `${CLOSE}; sync/budget-block.ts asks for the person's own expenses`,
	},
	"MonthClose.recalc": {
		history: true,
		paths: { "envelopes[].id": "Envelope" },
		reader: CLOSE,
	},
	"PayoffPlan.customOrder": {
		preference: true,
		paths: { "[]": "AssetAccount" },
		reader: "envelope/debt.service.ts: the order of the person's own debts",
	},
	"PayoffPlan.undo": {
		undoCopy: true,
		paths: {
			"plan.customOrder[]": "AssetAccount",
			"plan.envelopeId": "Envelope",
			"target.envelopeId": "Envelope",
		},
		reader:
			"envelope/debt.service.ts revertPayoffPlan: row-level security, and the plan's foreign key names the book",
	},
	"UserPageSetting.settings": {
		preference: true,
		paths: { "order[]": "AssetAccount", "categoryPreferences.{}": "Category" },
		reader:
			"accounts/order.ts and user-settings.ts: a sort order and flags of the person's own list",
	},
};

/**
 * Text at a path of a JSON column, or an id column, that names no row a reader
 * could reach through it. By `Model.column` or `Model.column path`.
 */
export const OPAQUE: Readonly<Record<string, string>> = {
	"Expense.planBatchId":
		"a batch made by the client: groups the person's own rows",
	"BudgetBook.legacyMigrationRunId":
		"the run that moved an old budget in: a label the server's script matches",
	"BudgetMovement.batchId": "groups the book's own movements",
	"BudgetMovement.actorUserId":
		"who wrote it: only ever compared with the caller",
	"BudgetDraft.fundedBatchId": "the batch of the book's own movements",
	"BudgetDraft.createdById": "who made it: never read",
	"IncomeRuleRun.batchId": "the batch of the book's own movements",
	"WealthTransfer.actorUserId":
		"who wrote it: only ever compared with the caller",
	"EnvelopeChange.actorUserId": "who wrote it: never read",
	"NeedsYouSnooze.itemId":
		"a kind and an id as one text: compared with the person's own items",
	"User.defaultAccounts {}": "a currency code",
	"UserPageSetting.settings defaultCurrency": "a currency code",
	"BudgetBook.styleUndo previous.startingMoneyConfirmedAt": "a time",
	"BudgetBook.leftProjects months.{}": "a month",
	"BudgetBook.leftProjects months.*.{}":
		"a shared project: compared with the projects of the person's own shares, never looked up",
	"BudgetBook.leftProjects seen.{}":
		"a membership: compared with the person's own, never looked up",
	"BudgetBook.leftProjects seen.*.projectId":
		"a shared project: compared with the projects of the person's own shares, never looked up",
	"Envelope.limitUndo previousTarget.targetDueDate": "a day",
	"EnvelopeChange.before target.targetDueDate": "a day",
	"MonthClose.checkpoint missingRates[].date": "a day",
	"MonthClose.checkpoint approximate[].date": "a day",
	"BudgetDraft.moves [].id":
		"a client id a new movement takes; one that is taken is refused by the primary key",
	"BudgetDraft.expectedIn [].id": "a client id, for the list only",
	"BudgetDraft.pretend [].id": "a client id, for the list only",
	"MonthClose.recalc changeId": "made for the recalculation, names no row",
	"MonthClose.recalc at": "a time",
	"MonthClose.summary currency": "a currency code",
	"MonthClose.summary held[].currency": "a currency code",
	"MonthClose.summary held[].counterparty":
		"someone the person shares costs with: compared between two closes, never looked up",
	"MonthClose.summary projects.{}":
		"a shared project: compared with the projects of the person's own shares, never looked up",
	"MonthClose.checkpoint missingRates[].currency": "a currency code",
	"MonthClose.checkpoint missingRates[].rateType": "a rate type",
	"MonthClose.checkpoint print": "a digest",
	"EnvelopeChange.before target.targetAmount": "an amount",
	"EnvelopeChange.before target.targetMonthlyAmount": "an amount",
	"EnvelopeChange.before target.targetCurrency": "a currency code",
	"EnvelopeChange.before target.targetRepeat": "a repeat code",
	"Envelope.limitUndo previousTarget.targetAmount": "an amount",
	"Envelope.limitUndo previousTarget.targetMonthlyAmount": "an amount",
	"Envelope.limitUndo previousTarget.targetCurrency": "a currency code",
	"Envelope.limitUndo previousTarget.targetRepeat": "a repeat code",
	"PayoffPlan.undo plan.extraMonthly": "an amount",
	"PayoffPlan.undo target.targetAmount": "an amount",
	"PayoffPlan.undo target.targetCurrency": "a currency code",
};

/** What one step of a path reaches in `value`. */
function step(value: unknown, name: string): unknown[] {
	if (Array.isArray(value)) return name === "[]" ? value : [];
	if (typeof value !== "object" || value === null || name === "[]") return [];
	if (name === "{}") return Object.keys(value);
	if (name === "*") return Object.values(value);
	return Object.hasOwn(value, name)
		? [(value as Record<string, unknown>)[name]]
		: [];
}

/** Everything `path` reaches in `value`. */
const at = (value: unknown, path: string): unknown[] =>
	(path.match(/[^.[\]]+|\[\]/g) ?? []).reduce<unknown[]>(
		(found, name) => found.flatMap((v) => step(v, name)),
		[value],
	);

export interface NamedId {
	readonly id: string;
	/** Where in the column it is, as `Paths` spells it. */
	readonly path: string;
	readonly targets: readonly IdTarget[];
	/** The row it names is not in use by it: a preference or an undo copy. */
	readonly isNoUse?: true;
}

/** Whether a row is not in use by what names it here. */
export const isNoUse = (column: string): boolean => {
	const { history, preference, undoCopy } = ROW_IDS[column] ?? {};
	return !!(history || preference || undoCopy);
};

/** The ids one stored value names. */
export function idsIn(column: string, value: unknown): NamedId[] {
	return Object.entries(ROW_IDS[column]?.paths ?? {}).flatMap(
		([path, target]) =>
			at(value, path)
				.filter((id): id is string => typeof id === "string" && id !== "")
				.map((id) => ({
					id,
					path,
					targets: [target].flat(),
					...(isNoUse(column) && { isNoUse: true as const }),
				})),
	);
}

const COLUMNS_OF = Object.keys(ROW_IDS).reduce((byModel, key) => {
	if (ROW_IDS[key]?.history) return byModel;
	const [model = "", column = ""] = key.split(".");
	return byModel.set(model, [...(byModel.get(model) ?? []), column]);
}, new Map<string, string[]>());

/** Every id a whole row names outside the inventory's `refs`, but for what is history. */
export const idsOfRow = (model: RecordModel, row: WireRow): NamedId[] =>
	(COLUMNS_OF.get(model) ?? []).flatMap((column) =>
		idsIn(`${model}.${column}`, row[column]),
	);
