/**
 * Every money write of the web, found in its source: it goes under the key of
 * its sheet's opening (lib/use-sent-write.ts), or it stands below with the check
 * in the service that refuses a second body. A money write is a procedure whose
 * API v1 route has a dry run or takes an amount, by the completeness map and the
 * contract; one with no route is named by hand. Where nothing refuses a second
 * body, the reason it does no harm stands here.
 */
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { contract, listContractRoutes } from "@retrospend/api-contract";
import { describe, expect, it } from "vitest";
import { inputPaths } from "../../packages/api-contract/src/protection/input-paths";
import { COMPLETENESS } from "../../scripts/api-v1-completeness.map";
import { scanSources, withoutComments } from "./source-scan";
import { REPO_ROOT } from "./uiRules/paths";

/** The sheets that send their key: two bodies of one opening could both be stored, or the second be called saved. */
const KEYED = [
	"budget/sheets/carry-overspend.tsx envelope.carryOverspend",
	"budget/sheets/from-wealth-sheet.tsx entry.transfer.save",
	"budget/sheets/from-wealth-sheet.tsx wealth.income.moveIn.save",
	"budget/sheets/limit-sheet.tsx envelope.setLimit",
	"budget/sheets/pay-debt-sheet.tsx envelope.recordDebtPayment",
	"budget/sheets/plan-sheet.tsx envelope.usePlan",
	"budget/sheets/reconcile-sheet.tsx envelope.reconcile",
	"budget/sheets/rule-editor.tsx envelope.createRule",
	"budget/sheets/welcome-back-sheet.tsx envelope.welcomeBack",
	"corrections/correct-sheet.tsx corrections.correct.save",
	"settle/settle-sheet.tsx settlement.paymentRecord",
];

/** Where a second body is refused: a file, and the words of the check in it. */
interface Check {
	why: string;
	file: string;
	has: string;
	writes: readonly string[];
}
const S = "src/server/services";
const REFUSED: readonly Check[] = [
	{
		why: "The movement ids are the opening's; other content under them is refused",
		file: `${S}/envelope/movement.service.ts`,
		has: "if (!matches(existing))",
		writes: ["envelope.assign", "envelope.move", "envelope.cover"],
	},
	{
		why: "The payment id is the opening's; another amount under it is refused",
		file: `${S}/envelope/splits.service.ts`,
		has: "if (!same)",
		writes: ["envelope.forgive"],
	},
	...(
		[
			["crud", ["envelope.createEnvelope", "envelope.updateEnvelope"]],
			["combine", ["envelope.archiveEnvelope", "envelope.mergeEnvelopes"]],
			["target", ["envelope.setTarget"]],
			["starting-money", ["envelope.confirmStartingMoney"]],
		] as const
	).map(([name, writes]) => ({
		why: "The change id is the opening's, and a used one is refused",
		file: `${S}/envelope/${name}.service.ts`,
		has: "await assertNewChange(tx, input.id)",
		writes,
	})),
	{
		why: "The row's id is the opening's; a taken one is refused",
		file: "src/server/api/unique-violation.ts",
		has: 'problem: "id_taken"',
		writes: [
			"entry.transfer.save",
			"wealth.income.add.save",
			"entry.expense.create.save",
			"entry.shared.create.save",
			"sharedTransaction.create",
			"wealth.createAsset",
			"recurring.create",
			// A deleted row put back under its own id.
			"entry.expense.restore.save",
			"entry.shared.restore.save",
		],
	},
	{
		why: "It names the stamp the form was made on; a newer row refuses it",
		file: `${S}/entry/guarded.mutation.ts`,
		has: "now.getTime() !== Date.parse(stamp)",
		writes: [
			"entry.expense.update.save",
			"entry.shared.update.save",
			"entry.expense.revert.save",
			"entry.shared.revert.save",
		],
	},
	{
		why: "It names the version and the balance it saw",
		file: `${S}/accounts/expected-state.ts`,
		has: "row.version !== expectedVersion",
		writes: [
			"wealth.updateAsset",
			"wealth.updateAssetBalance",
			"wealth.accounts.revertBalanceUpdate.save",
		],
	},
	{
		why: "It names the stamp the form was made on",
		file: `${S}/recurring.service.ts`,
		has: 'new RecurringRefusal("changed"',
		writes: ["recurring.update"],
	},
	{
		why: "The template has moved past the due date it names",
		file: "packages/domain/src/recurring-post/plan.ts",
		has: 'refuse("already_posted"',
		writes: ["recurring.confirmAndCreate", "recurring.skip"],
	},
	{
		why: "Another style than the stored one is another wish; the money now is only asked once",
		file: `${S}/envelope/style.service.ts`,
		has: "that is your style already",
		writes: ["envelope.setStyle"],
	},
	{
		why: "There is one budget to start",
		file: `${S}/envelope/book.service.ts`,
		has: '"BOOK_EXISTS"',
		writes: ["envelope.setup"],
	},
	{
		why: "The balances must be the ones the sheet listed",
		file: `${S}/project/settle-all.mutation.ts`,
		has: "!samePlan(planned, input.expect)",
		writes: ["project.settleAll"],
	},
	{
		why: "A file is imported once",
		file: `${S}/import/commit.mutation.ts`,
		has: "This file was already imported",
		writes: ["importQueue.commit"],
	},
	{
		why: "One open request for an expense",
		file: `${S}/corrections/fix-request.service.ts`,
		has: "You already asked for this to be fixed",
		writes: ["corrections.askToFix.save"],
	},
];

/** The body only names the thing it is about, so there is no second one; `has` is what a repeat meets. */
const FIXED_BODY: readonly Omit<Check, "why">[] = [
	{
		file: `${S}/envelope/movement.service.ts`,
		has: '"ALREADY_UNDONE"',
		writes: ["envelope.undo"],
	},
	{
		file: `${S}/envelope/fix.service.ts`,
		has: 'input.batchId, "FIX_NEGATIVE"',
		writes: ["envelope.fixNegative"],
	},
	{
		file: `${S}/envelope/rule-crud.service.ts`,
		has: "batchId: input.batchId }",
		writes: ["envelope.applyRuleToMonth"],
	},
	{
		file: `${S}/envelope/draft.service.ts`,
		has: 'stored.every((x) => x.kind === "PLAN_APPLY")',
		writes: ["envelope.fundPlanNow"],
	},
	{
		file: `${S}/envelope/draft.service.ts`,
		has: "that What if was already applied",
		writes: ["envelope.applyDraft"],
	},
	{
		file: `${S}/envelope/draft.service.ts`,
		has: "only a saved plan can be taken back",
		writes: ["envelope.unapplyDraft"],
	},
	{
		file: `${S}/envelope/envelope-change.ts`,
		has: "if (row.undoneAt)",
		writes: ["envelope.undoChange"],
	},
	{
		file: `${S}/envelope/setup-undo.service.ts`,
		has: "that budget was already taken back",
		writes: ["envelope.undoSetup"],
	},
	{
		file: `${S}/envelope/limits.service.ts`,
		has: "there is no limit change to undo",
		writes: ["envelope.revertLimit"],
	},
	{
		file: `${S}/envelope/style.service.ts`,
		has: "there is no style change to undo",
		writes: ["envelope.revertStyle"],
	},
	{
		file: `${S}/envelope/debt.service.ts`,
		has: 'invalid("nothing to undo")',
		writes: ["envelope.revertPayoffPlan"],
	},
	{
		file: `${S}/envelope/adjustment.ts`,
		has: "no such adjustment",
		writes: ["envelope.removeAdjustment"],
	},
	{
		file: `${S}/envelope/splits.service.ts`,
		has: "nothing to take back",
		writes: ["envelope.unforgive"],
	},
	{
		file: `${S}/transfers/delete.mutation.ts`,
		has: "Transfer not found",
		writes: ["wealth.transfers.delete.save"],
	},
	{
		file: `${S}/income/delete.mutation.ts`,
		has: "Income not found",
		writes: ["wealth.income.delete.save"],
	},
	{
		file: `${S}/income/move-in.mutation.ts`,
		has: "That Move in is not in your budget",
		writes: ["wealth.income.undoMoveIn.save"],
	},
	{
		file: `${S}/accounts/manage.ts`,
		has: "if (asset.closedAt) return",
		writes: ["wealth.closeAsset"],
	},
	{
		file: `${S}/accounts/manage.ts`,
		has: "if (!asset.closedAt) return",
		writes: ["wealth.reopenAsset"],
	},
	{
		file: `${S}/accounts/manage.ts`,
		has: "result.count === 0",
		writes: ["wealth.deleteAssetPermanently"],
	},
	{
		file: `${S}/entry/guarded.mutation.ts`,
		has: "now.getTime() !== Date.parse(stamp)",
		writes: ["entry.expense.delete.save", "entry.shared.delete.save"],
	},
	{
		file: `${S}/payments/confirm.mutation.ts`,
		has: '["PROPOSED"]',
		writes: ["settlement.paymentConfirm"],
	},
	{
		file: `${S}/payments/confirm.mutation.ts`,
		has: "Only the person who confirmed this payment can undo it",
		writes: ["settlement.paymentUnconfirm"],
	},
	{
		file: `${S}/payments/reverse.mutation.ts`,
		has: "Settlement is already rejected",
		writes: ["settlement.reject"],
	},
	{
		file: `${S}/people/undo-payment.ts`,
		has: "Payment not found",
		writes: ["people.undoPayment"],
	},
	{
		file: `${S}/project/settle-all-undo.mutation.ts`,
		has: "That payment is not in this project",
		writes: ["project.settleAllUndo"],
	},
	{
		file: `${S}/recurring-delete.mutation.ts`,
		has: "Recurring template not found",
		writes: ["recurring.delete.save"],
	},
	{
		file: `${S}/recurring-delete-web.service.ts`,
		has: "spendSignature(db, userId, token.sig",
		writes: ["recurring.restore.save"],
	},
	{
		file: `${S}/recurring-confirm.mutation.ts`,
		has: "Recurring entry not found",
		writes: ["recurring.unconfirm"],
	},
	{
		file: `${S}/recurring-skip.mutation.ts`,
		has: "Undo the later change first",
		writes: ["recurring.unskip"],
	},
	{
		file: `${S}/corrections/undo-correction.ts`,
		has: "That correction is already undone",
		writes: ["corrections.undoCorrection.save"],
	},
	{
		file: `${S}/corrections/fix-request.service.ts`,
		has: "That request was already answered",
		writes: ["corrections.respondToFix.save", "corrections.withdrawFix.save"],
	},
	{
		file: `${S}/corrections/fix-request.service.ts`,
		has: "That request is already closed",
		writes: ["corrections.cancelFix.save"],
	},
	{
		file: `${S}/corrections/fix-request.service.ts`,
		has: "That request cannot be put back",
		writes: ["corrections.restoreFix.save"],
	},
	{
		file: `${S}/shared-expenses/answer-share.mutation.ts`,
		has: "Your share changed since. Undo is no longer safe.",
		writes: ["verification.restoreAnswer.save"],
	},
	{
		file: `${S}/import/undo.mutation.ts`,
		has: "There is no import to undo",
		writes: ["importQueue.undo"],
	},
	{
		file: `${S}/project/project-write.service.ts`,
		has: "await tx.project.delete({ where: { id } })",
		writes: ["project.delete"],
	},
	{
		file: `${S}/shared-expenses/project-permissions.ts`,
		has: "Shared transaction not found",
		writes: ["sharedTransaction.delete"],
	},
];

/**
 * Nothing refuses a second body here. Each sets a value on a row that exists, so
 * nothing is stored twice; a first save that lands after the corrected one wins.
 */
const SETS_A_VALUE: Readonly<Record<string, string>> = {
	"envelope.savePayoffPlan": "the monthly extra of the one payoff plan",
	"envelope.setShareCategory": "the category of one share",
	"envelope.updateRule": "the web only turns a rule on or off with it",
	"envelope.saveDraft":
		"a plan or a What if by its id; it moves nothing until it is applied",
	"wealth.importAssets":
		"accounts by their name: a second file sets the balances of the first",
	"settings.updateGeneral": "the monthly income of the settings",
	"paymentMethod.upsert": "the whole list of ways to be paid",
	"entry.expense.categorize.save": "the category of the picked expenses",
	"project.update": "a project's name, budget and options",
	"project.setMembershipDates": "a member's first and last day",
	"verification.answer.save": "accept or reject, by a button each",
	"categories.create": "a category has no amount, and a used name is refused",
	"categories.update": "a category's name, color and icon",
	"categories.remove": "a category that is gone cannot be merged again",
	"categories.restore": "the category it brings back is there once",
};

/**
 * Nothing refuses a second one, and both stay: the web sends no id. The amount
 * in it is a goal that counts in no balance, and the second one is in the list.
 */
const MADE_AGAIN: Readonly<Record<string, string>> = {
	"project.create": "a project with its budget, which is deleted there",
};

const WEB = scanSources({
	roots: ["src"],
	include: /\.tsx?$/,
	exclude: /\.test\.tsx?$|\/src\/(server|test)\//,
}).map((path) => ({
	file: relative(join(REPO_ROOT, "src/features"), path),
	code: withoutComments(readFileSync(path, "utf8")),
}));
/** Every `api.<path>.useMutation(<options>` of the web. */
const SITES = WEB.flatMap(({ file, code }) =>
	[
		...code.matchAll(
			/\bapi((?:\s*\.\s*\w+)+?)\s*\.\s*useMutation\(\s*([\w.]*)/g,
		),
	].map(([, path = "", options = ""]) => ({
		file,
		path: path.replace(/\s/g, "").slice(1),
		isKeyed: options === "sent.options",
	})),
);

const routes = listContractRoutes(contract);
const previewed = new Set(routes.map((r) => r.meta.previewOf).filter(Boolean));
/** The routes that write an amount, with a dry run or without: a rule, a draft, a project's budget. */
const taking = new Set(
	routes
		.filter(
			(r) =>
				r.method !== "GET" &&
				!r.meta.previewOf &&
				inputPaths(r).some((path) =>
					/(amount|monthlyIncome)$/i.test(path.split(".").at(-1) ?? ""),
				),
		)
		.map((r) => `${r.method} ${r.path}`),
);
/** With no route the contract says nothing of it. */
const MONEY_WITH_NO_ROUTE = ["wealth.importAssets"];
const isMoney = (path: string) => {
	const entry = COMPLETENESS[path];
	if (!entry || !("routes" in entry)) return MONEY_WITH_NO_ROUTE.includes(path);
	return entry.routes.some((route) => {
		const [method, at = ""] = route.split(" ");
		return method !== "GET" && (previewed.has(at) || taking.has(route));
	});
};
const money = SITES.filter(({ path }) => isMoney(path));
const allowed = [
	...REFUSED.flatMap(({ writes }) => writes),
	...FIXED_BODY.flatMap(({ writes }) => writes),
	...Object.keys(SETS_A_VALUE),
	...Object.keys(MADE_AGAIN),
];

describe("money writes of the web", () => {
	it("are all found: no mutation is made in a way this test cannot read", () => {
		const made = WEB.reduce(
			(n, { code }) => n + (code.match(/\.\s*useMutation\(/g)?.length ?? 0),
			0,
		);
		expect(SITES).toHaveLength(made);
		expect(money.length).toBeGreaterThan(90);
		// The raw client skips the hooks: one asks and never writes, one signs in.
		const raw = WEB.filter(({ code }) =>
			/\bclient\s*(\.\s*\w+)+\s*\.\s*mutate\(/.test(code),
		).map(({ file }) => file);
		expect(raw.sort()).toEqual([
			"../lib/protection/old-account.ts",
			"../lib/use-sent-write.ts",
		]);
	});

	it("with no API route are named by hand: every one but sign-in, guests and the admin page is looked at", () => {
		const unrouted = SITES.map(({ path }) => path).filter((path) => {
			const entry = COMPLETENESS[path];
			return entry && "kind" in entry && entry.kind !== "internal";
		});
		expect(
			unrouted.filter((path) => !path.startsWith("admin.")).sort(),
		).toEqual([
			"deviceSession.disconnect",
			...MONEY_WITH_NO_ROUTE,
			"wealth.setAssetIcon",
		]);
	});

	it("go under the key of the opening where the sheet needs it", () => {
		const keyed = SITES.filter((site) => site.isKeyed);
		expect(keyed.map(({ file, path }) => `${file} ${path}`).sort()).toEqual(
			KEYED,
		);
		for (const { file, code } of WEB)
			if (keyed.some((site) => site.file === file))
				expect(code, file).toMatch(/const sent = (useSheetKey|useSentWrite)\(/);
	});

	it("or are named here, with what refuses a second body", () => {
		const open = money
			.filter((site) => !site.isKeyed && !allowed.includes(site.path))
			.map(({ file, path }) => `${file} ${path}`);
		expect(open).toEqual([]);
	});

	it("each once, and none that the web no longer makes without a key", () => {
		expect(allowed.filter((p, i) => allowed.indexOf(p) !== i)).toEqual([]);
		const unkeyed = new Set(
			money.filter((site) => !site.isKeyed).map(({ path }) => path),
		);
		expect(allowed.filter((path) => !unkeyed.has(path))).toEqual([]);
	});

	it.each([...REFUSED, ...FIXED_BODY])(
		"$writes: the check is there",
		({ file, has }) => {
			const code = withoutComments(readFileSync(join(REPO_ROOT, file), "utf8"));
			expect(code.includes(has), `${file}: ${has}`).toBe(true);
		},
	);
});
