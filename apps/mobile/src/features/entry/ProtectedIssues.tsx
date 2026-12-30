import type { Issue } from "@retrospend/device-server";
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useDayText } from "@/features/currencies/parts";
import { useMoneyText } from "@/features/read/useMoneyText";
import { WaysOut } from "@/features/settings/protection/WaysOut";
import { UpdateBalanceAction } from "@/features/wealth/UpdateBalanceAction";
import { type TurnResult, useLifecycle } from "@/protection/lifecycle-context";
import { useProtected } from "@/protection/useProtected";
import { useTheme } from "@/theme";
import { showAlert } from "@/ui/alert";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { useToast } from "@/ui/Toast";
import { ExportChoiceAction } from "./ExportChoiceAction";
import { announceEntryChange } from "./events";
import {
	actionsOf,
	isOfVault,
	refusalOf,
	rowsOf,
	UNREADABLE,
} from "./issueKinds";
import { KeepAction } from "./KeepAction";
import { wordsOf } from "./setAside";
import { useSaidHere } from "./useSaidHere";

/** What the protected store could not take, read again whenever it changes. */
export function useProtectionIssues(): Issue[] {
	const lifecycle = useLifecycle();
	const [issues, setIssues] = useState<Issue[]>([]);
	useEffect(() => {
		if (!lifecycle) return setIssues([]);
		let gone = false;
		const read = () => {
			lifecycle
				.issues()
				.then((found) => {
					if (!gone) setIssues(found);
				})
				// The last list stays: an unread one is not an empty one.
				.catch(() => undefined);
		};
		read();
		const stop = lifecycle.subscribe(read);
		return () => {
			gone = true;
			stop();
		};
	}, [lifecycle]);
	return issues;
}

/** The rows of the list. `inSheet`: in the composer, without what lasts and can't be settled there. */
export function useIssueRows({ inSheet = false } = {}): Issue[] {
	const issues = useProtectionIssues();
	return useMemo(() => rowsOf(issues, !inSheet), [issues, inSheet]);
}

/** What the person typed, when the change has a name of its own. */
function nameOf(issue: Issue): string | null {
	if (issue.kind === "set_aside") return wordsOf(issue).name;
	if (issue.kind === "check_balance") return issue.account.name;
	if (!("action" in issue)) return null;
	const input = issue.action.input as {
		title?: unknown;
		name?: unknown;
	} | null;
	const name = input?.title ?? input?.name;
	return typeof name === "string" && name !== "" ? name : null;
}

const SET_ASIDE = {
	added: "set_aside_added",
	edited: "set_aside_edited",
	removed: "set_aside_removed",
} as const;
/** The same after a period that ended without it: nothing was restored. */
const ENDED = {
	added: "ended_added",
	edited: "ended_edited",
	removed: "ended_removed",
} as const;

/**
 * Why it is listed. Nothing refused a change that waits for an earlier one, or
 * a link whose shared write nobody can vouch for any more.
 */
function reasonOf(issue: Issue) {
	if (issue.kind === "held") return "other_period";
	if (issue.kind === "set_aside")
		return (issue.ended ? ENDED : SET_ASIDE)[wordsOf(issue).lost];
	if (issue.kind === "unreadable")
		return issue.why ? UNREADABLE[issue.why] : "unreadable";
	if (issue.kind === "check_balance" || issue.kind === "unproven") return null;
	if (issue.kind === "refused") {
		if (issue.error.code === "held") return "held";
		// What it waited for is settled: nothing is wrong with it; the row says that it is not synced yet.
		if (issue.error.code === "not_sent") return null;
		if (issue.error.code === "answer_expired") return "unconfirmed";
	}
	return issue.kind;
}

/** What was set aside: its amount and day, and how much else goes with it. */
function useSetAsideLine() {
	const t = useTranslations("protection.issues");
	const money = useMoneyText();
	const day = useDayText();
	return (issue: Issue): string | null => {
		if (issue.kind !== "set_aside") return null;
		const words = wordsOf(issue);
		const parts = [
			words.money && money(words.money, { cents: true }),
			words.day && day(words.day),
			words.more > 0 && t("more", { count: words.more }),
		].filter(Boolean);
		return parts.length > 0 ? parts.join(" \u00b7 ") : null;
	};
}

/** One refused change or suspect record, with the actions its kind has (issueKinds.ts). */
export function ProtectedIssue({
	issue,
	inSheet = false,
	isPartial = false,
}: {
	issue: Issue;
	inSheet?: boolean;
	/** Records may be missing: the row of the vault says it, and no note does. */
	isPartial?: boolean;
}) {
	const t = useTranslations("protection.issues");
	const tw = useTranslations("protection.without");
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.composer");
	const ta = useTranslations("mobile.activity");
	const lifecycle = useLifecycle();
	const toast = useToast();
	const { space } = useTheme();
	const [busy, setBusy] = useState(false);
	const setAsideLine = useSetAsideLine();
	const { said, say, tell, clear } = useSaidHere(inSheet);
	const isProtected = useProtected();
	const { kind } = issue;
	const actions = actionsOf(issue);
	const isSetAside = kind === "set_aside";
	const ownName = nameOf(issue);
	const isVault = isOfVault(issue);
	const mayLeave = "mayLeave" in issue && issue.mayLeave === true;
	const reason = reasonOf(issue);
	// The vault is no record: what is said of it is what its row is called.
	const vaultLine = isVault ? (reason ? t(reason) : tw("unsureAny")) : null;
	const name =
		vaultLine ??
		ownName ??
		t(
			"action" in issue || isSetAside
				? "change"
				: kind === "dropped"
					? "upload"
					: "record",
		);
	// Keeping a set-aside removal deletes, so letting go of it keeps the record.
	const removal =
		issue.kind === "set_aside" && wordsOf(issue).lost === "removed";
	const put = removal
		? t("keep")
		: actions.away === "dismiss"
			? tc("dismiss")
			: actions.away === "confirm"
				? t("balanceRight")
				: ts("sync.discard");
	/** An account that is not protected has no rows here to put it back into, so there only what the server takes is kept (device-sync, plain-expense.ts). */
	const canKeep = issue.kind === "set_aside" && issue.keeps !== "export";
	/** Rows only this phone has, of an account whose export no longer holds them. A deletion is no such row. */
	const lastCopy =
		issue.kind === "set_aside" &&
		(!canKeep || !isProtected) &&
		issue.rows.some(({ change }) => change !== "removed")
			? issue
			: null;
	/** Where nothing here can keep them a file goes before letting go of them. */
	const needsFile = lastCopy !== null && !canKeep;
	const [isExported, setExported] = useState(false);
	const lines = [
		setAsideLine(issue),
		issue.kind === "refused" && issue.error.code === "not_sent"
			? ta("row.unsynced")
			: null,
		!isVault && reason ? t(reason) : null,
		isVault && reason && kind !== "withheld" && (mayLeave || isPartial)
			? tw("unsureAny")
			: null,
		kind === "check_balance" && issue.budget
			? t("check_balance_budget", { budget: issue.budget.name })
			: null,
		kind === "check_balance" && issue.discarding === "refused"
			? t("check_balance_first")
			: null,
		actions.away === "giveUp" && !isSetAside ? t("lastCopy") : null,
	].filter((line) => line !== null);

	async function run(job: () => Promise<TurnResult>) {
		if (busy) return;
		setBusy(true);
		clear();
		const result = await job().catch(
			(error: Error | null): TurnResult => ({
				ok: false,
				reason: "failed",
				detail: error?.name,
			}),
		);
		setBusy(false);
		announceEntryChange();
		// Settled already, by the tap before this one or elsewhere: the row goes.
		if (result.ok) {
			if (removal)
				toast.show({
					message: ownName ? t("kept", { name: ownName }) : t("keptIt"),
				});
			return;
		}
		if (result.detail === "not_listed") return;
		// A change that was refused is sent again, and the code is then the
		// server's: only the others are answered by the store itself.
		const isStores = kind !== "refused";
		const refusal = isStores ? refusalOf(result.detail, removal) : null;
		tell(refusal ? t(refusal) : ts("sync.retryFailed"));
	}
	const discard = () =>
		void run(async () => {
			// Letting go of it may do something else by now than the person was told.
			const now = await lifecycle?.issues();
			const seen = now?.find((i) => i.kind === kind && i.id === issue.id);
			if (seen && actionsOf(seen).away !== actions.away)
				return { ok: false, reason: "failed", detail: "DiscardRefused" };
			// The word on a balance is on the one that was listed.
			const done =
				issue.kind === "check_balance"
					? await lifecycle?.discard(issue.id, kind, issue.seen)
					: await lifecycle?.discard(issue.id, kind);
			return done === "not_listed" || done === "changed_since"
				? { ok: false, reason: "failed", detail: done }
				: { ok: true };
		});
	/**
	 * Title only, as the system asks: what it means is on the screen. A record
	 * that cannot be read may be the leg of a deleted expense, and then a
	 * balance keeps the old figure, so that is said of every record.
	 */
	const askToGiveUp = () =>
		showAlert(
			!removal
				? t("giveUp")
				: ownName
					? t("keepTitle", { name: ownName })
					: t("keepIt"),
			isSetAside ? undefined : t("giveUpBalance"),
			[
				{ text: tc("cancel"), style: "cancel" },
				{
					text: put,
					style: removal ? "default" : "destructive",
					onPress: discard,
				},
			],
		);

	return (
		<View style={{ gap: space[1] }}>
			<View accessible style={{ gap: space[1] }}>
				<Text numberOfLines={isVault ? undefined : 1}>
					{kind === "check_balance"
						? t("check_balance", { account: name })
						: name}
				</Text>
				{lines.map((line) => (
					<Text key={line} tone="fg2" variant="small">
						{line}
					</Text>
				))}
			</View>
			<View
				style={{
					flexDirection: "row",
					alignItems: "center",
					flexWrap: "wrap",
				}}
			>
				{kind === "check_balance" ? (
					<UpdateBalanceAction account={issue.account} disabled={busy} />
				) : null}
				{canKeep ? (
					<KeepAction
						disabled={busy}
						id={issue.id}
						name={ownName}
						removal={removal}
						tell={tell}
					/>
				) : null}
				{lastCopy ? (
					<ExportChoiceAction
						disabled={busy}
						issue={lastCopy}
						name={name}
						onOut={() => setExported(true)}
						say={say}
					/>
				) : null}
				{actions.retry && !isSetAside ? (
					<TextAction
						accessibilityLabel={`${tc("retry")}, ${name}`}
						disabled={busy}
						label={tc("retry")}
						onPress={() =>
							void run(
								async () =>
									(await lifecycle?.retry(issue.id, kind)) ?? {
										ok: false,
										reason: "failed",
									},
							)
						}
					/>
				) : null}
				{mayLeave ? (
					<WaysOut disabled={busy} inSheet={inSheet} name={name} say={say} />
				) : null}
				{actions.away ? (
					<TextAction
						accessibilityLabel={`${put}, ${name}`}
						disabled={busy || (needsFile && !isExported)}
						label={put}
						onPress={actions.away === "giveUp" ? askToGiveUp : discard}
						tone={
							removal ||
							actions.away === "dismiss" ||
							actions.away === "confirm"
								? "brand"
								: "danger"
						}
					/>
				) : null}
			</View>
			{said ? <Text variant="small">{said}</Text> : null}
		</View>
	);
}
