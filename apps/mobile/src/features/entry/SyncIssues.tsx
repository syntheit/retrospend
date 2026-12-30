import { isEnvelopeEntry } from "@retrospend/api-client/envelope-wire";
import { CATEGORY_NAME_MAX } from "@retrospend/api-contract/categories";
import { sameCategoryName } from "@retrospend/domain/category-name";
import { useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import {
	PARKED_CATEGORY,
	PARKED_CHAIN_LOST,
	PARKED_UNREADABLE,
	UNWRITABLE,
	UNWRITABLE_SENT,
} from "@/data/outbox-chain";
import type { MovementAsk } from "@/features/budget/rebaseMovement";
import { envelopeById } from "@/features/budget/source";
import { usePartial } from "@/features/read/PartialNote";
import { categoryNameValid } from "@/features/settings/categories/source";
import { Note } from "@/features/write/parts";
import { useFigureLabel } from "@/features/write/useFigureLabel";
import { useFormatMoney } from "@/lib/money";
import { useTheme } from "@/theme";
import { showAlert } from "@/ui/alert";
import { LoadingIndicator } from "@/ui/LoadingIndicator";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { TextField } from "@/ui/TextField";
import { useToast } from "@/ui/Toast";
import { useChangeWords } from "./changeWords";
import { announceEntryChange } from "./events";
import { isOfVault } from "./issueKinds";
import { ProtectedIssue, useIssueRows } from "./ProtectedIssues";
import { type RebaseOffer, useParkedEntries } from "./parked";
import { isBudgetKind, type ParkedEntry, rebases } from "./parked-entry";
import { changeLines } from "./preview";
import {
	PARKED_ACCOUNT_CHANGED,
	PARKED_BUDGET_ID_REUSED,
	PARKED_BUDGET_MONTH_CLOSED,
	PARKED_BUDGET_OVER_CAP,
	PARKED_CATEGORY_CHANGED,
	PARKED_ENVELOPE_CHANGED,
	PARKED_STAMP,
	RECURRING_ALREADY_POSTED,
	RECURRING_CHANGED,
} from "./send";
import { useSaidHere } from "./useSaidHere";

/** What the row says: another device changed or deleted it, an earlier change never synced, it may have been saved, it waits for its category, its month closed, or the server refused it. A cap is said with the amount (`capLine`). */
function lineOf(
	entry: ParkedEntry,
):
	| "sync.deleted"
	| "sync.waiting"
	| "sync.monthClosed"
	| "sync.changed"
	| "sync.lost"
	| "sync.maybeSaved"
	| "sync.retryFailed"
	| "sync.refused" {
	if (entry.gone) return "sync.deleted";
	if (entry.reason === UNWRITABLE) return "sync.retryFailed";
	if (entry.reason === PARKED_CATEGORY) return "sync.waiting";
	if (entry.reason === PARKED_BUDGET_MONTH_CLOSED) return "sync.monthClosed";
	if (
		entry.reason === PARKED_STAMP ||
		entry.reason === PARKED_ACCOUNT_CHANGED ||
		entry.reason === PARKED_CATEGORY_CHANGED ||
		entry.reason === PARKED_ENVELOPE_CHANGED ||
		entry.reason === RECURRING_CHANGED ||
		entry.reason === RECURRING_ALREADY_POSTED
	)
		return "sync.changed";
	if (entry.reason === PARKED_CHAIN_LOST) return "sync.lost";
	// An envelope edit whose change id the server holds was most likely saved (its answer was lost past the replay window): the next pull shows it.
	if (
		entry.reason === UNWRITABLE_SENT ||
		(entry.reason === PARKED_BUDGET_ID_REUSED &&
			isEnvelopeEntry({ entity: entry.entity }))
	)
		return "sync.maybeSaved";
	return "sync.refused";
}

/**
 * "Couldn't sync": entries the server refused, kept on the phone. Each has
 * Try again and Discard; a row another device deleted has Discard only.
 * Try again on a row another device changed saves your change over the newer
 * version, after a dry run of it. Nothing shows when nothing is parked, so
 * Home, Activity and the composer can all put it at their top. It also says
 * there that records of a protected account may be missing.
 */
export function SyncIssues({
	padded,
	noted = true,
}: {
	padded?: boolean;
	/** False where the screen already says above that records may be missing. */
	noted?: boolean;
}) {
	const t = useTranslations("mobile.composer");
	const td = useTranslations("mobile.composer.delete");
	const tr = useTranslations("mobile.recurring");
	const tc = useTranslations("mobile.common");
	const tg = useTranslations("mobile.settings.categories");
	const { space } = useTheme();
	const { format } = useFormatMoney();
	const { money, marked } = useChangeWords();
	const tb = useTranslations("mobile.budget");
	const toast = useToast();
	const { entries, retry, rebase, rename, movement, discard } =
		useParkedEntries();
	// A dry run is only there once the person presses, and is said at once.
	const label = useFigureLabel({ said: entries.length > 0 || null });
	// The new name typed for a category the server refused for its name, by entry.
	const [typed, setTyped] = useState<Record<string, string>>({});
	// The entry being sent again: Android shows the loading indicator beside it.
	const [retrying, setRetrying] = useState<string | null>(null);
	const { said, tell, clear } = useSaidHere(!padded);
	/** The entry that `said` is of. */
	const [about, setAbout] = useState<string | null>(null);
	const inSheet = !padded;
	const issues = useIssueRows({ inSheet });
	const isPartial = usePartial();
	// The row of the vault says the same.
	const partial = isPartial && noted && !issues.some(isOfVault);
	const tp = useTranslations("protection.issues");
	const hasRows = entries.length > 0 || issues.length > 0;
	if (!hasRows && !partial) return null;
	/** Nothing of it is known but that it is there: the name says all, with no second line. */
	const unreadable = (entry: ParkedEntry) => entry.reason === PARKED_UNREADABLE;
	/** A delete names the row by id only: it reads as the delete it is. */
	const name = (entry: ParkedEntry) =>
		unreadable(entry) ? t("sync.unreadable") : entry.title || td("button");

	/** The dry run as the alert's one line: the first place that moves, and how many more. */
	function previewLine(offer: RebaseOffer): string | undefined {
		const [first, ...rest] = changeLines(offer.diff).moved;
		if (!first) return undefined;
		const figure = `${label(first.figure).name} ${marked(money(first.delta, "exceptZero"), first.approx)}`;
		return rest.length > 0
			? t("changes.oneLineMore", { figure, count: rest.length })
			: figure;
	}

	/** What a refused movement says: a cap with what the envelope holds, otherwise the row's line. */
	const lineText = (entry: ParkedEntry) =>
		entry.reason === PARKED_BUDGET_OVER_CAP &&
		entry.availableMinor !== undefined &&
		entry.amount
			? tb("movement.overCap", {
					amount:
						format(
							{ minor: entry.availableMinor, currency: entry.amount.currency },
							{ cents: true },
						) ?? "",
				})
			: t(lineOf(entry));

	/** The movements in the current month as one line: the first envelope that moves, and how many more. */
	function movementLine(ask: MovementAsk): string | undefined {
		const [first, ...rest] = ask.result.envelopes.filter(
			(e) => e.before.minor !== e.after.minor,
		);
		if (!first) return undefined;
		const name =
			envelopeById(ask.data, first.id)?.name ?? tb("preview.envelopeFallback");
		const figure = `${tb("preview.leftOf", { name })} ${tb(
			"preview.beforeAfter",
			{
				before: money(first.before),
				after: money(first.after),
			},
		)}`;
		const more = ask.count - 1 + rest.length;
		return more > 0
			? t("changes.oneLineMore", { figure, count: more })
			: figure;
	}

	const newName = (entry: ParkedEntry) => typed[entry.clientId] ?? entry.title;
	/** A name that is not blank, fits, and is not the one the server refused. */
	const renamable = (entry: ParkedEntry) => {
		const text = newName(entry);
		return categoryNameValid(text) && !sameCategoryName(text, entry.title);
	};

	/** What is said from here on is of this entry. */
	const start = (entry: ParkedEntry) => {
		clear();
		setAbout(entry.clientId);
	};

	/** The way out of a name taken: the same write under the name typed, back in line. */
	async function renameTo(entry: ParkedEntry, text: string) {
		start(entry);
		const result = await rename(entry.clientId, text);
		announceEntryChange();
		if (result.status === "renamed") return;
		// Refused: the device holds that name too. Otherwise the entry is no longer waiting on a name.
		tell(result.status === "refused" ? tg("taken") : t("sync.retryFailed"));
	}

	async function tryAgain(entry: ParkedEntry) {
		if (retrying !== null) return;
		setRetrying(entry.clientId);
		start(entry);
		try {
			const rebased = rebases(entry);
			// A movement whose month closed is booked in the current month and asked about, never sent as it was.
			if (rebased && isBudgetKind(entry.kind)) {
				const ask = await movement();
				if (!ask) {
					tell(t("sync.retryFailed"));
					return;
				}
				// A stop had already queued the replacements: the old ones are gone, nothing to ask.
				if ("finished" in ask) {
					announceEntryChange();
					return;
				}
				showAlert(t("sync.monthClosedAsk"), movementLine(ask), [
					{ text: tc("cancel"), style: "cancel" },
					{
						text: t("save"),
						onPress: async () => {
							const sent = await ask.save();
							announceEntryChange();
							if (!sent) tell(t("sync.retryFailed"));
						},
					},
				]);
				return;
			}
			// A write that met a newer row is shown against that row first.
			const offer = rebased ? await rebase(entry.clientId) : null;
			if (rebased && !offer) {
				tell(t("sync.retryFailed"));
				return;
			}
			if (offer) {
				const isDelete = offer.kind === "delete";
				showAlert(
					isDelete
						? td("title")
						: offer.kind === "confirm"
							? t("sync.rebaseConfirm")
							: offer.kind === "skip"
								? t("sync.rebaseSkip")
								: t("sync.rebaseTitle"),
					previewLine(offer),
					[
						{ text: tc("cancel"), style: "cancel" },
						{
							text: isDelete
								? td("anyway")
								: offer.kind === "confirm"
									? tr("confirm.submit")
									: offer.kind === "skip"
										? tr("skip.submit")
										: t("save"),
							style: isDelete ? "destructive" : "default",
							onPress: async () => {
								const sent = await offer.save();
								announceEntryChange();
								if (!sent) tell(t("sync.retryFailed"));
							},
						},
					],
				);
				return;
			}
			const sent = await retry(entry.clientId);
			announceEntryChange();
			if (!sent) tell(t("sync.retryFailed"));
		} finally {
			setRetrying(null);
		}
	}

	return (
		<View
			style={{
				gap: space[2],
				...(padded ? { padding: space[4] } : null),
			}}
		>
			{partial ? <Note tone="attention">{tp("partial")}</Note> : null}
			{hasRows ? (
				<Text accessibilityRole="header" tone="attention" variant="section">
					{t("sync.title")}
				</Text>
			) : null}
			{issues.map((issue) => (
				// An account and its own record are two issues with one id.
				<ProtectedIssue
					inSheet={inSheet}
					isPartial={isPartial}
					issue={issue}
					key={isOfVault(issue) ? "vault" : `${issue.kind}:${issue.id}`}
				/>
			))}
			{entries.map((entry) => (
				<View key={entry.clientId} style={{ gap: space[1] }}>
					{/* One stop for what it is; Try again and Discard stay their own stops. */}
					<View accessible style={{ gap: space[1] }}>
						<View style={{ flexDirection: "row", gap: space[3] }}>
							<Text numberOfLines={1} style={{ flex: 1 }}>
								{name(entry)}
							</Text>
							{entry.amount ? (
								<Text tabular>
									{format(entry.amount, { cents: true }) ?? ""}
								</Text>
							) : null}
						</View>
						{unreadable(entry) ? null : (
							<Text tone="fg2" variant="small">
								{lineText(entry)}
							</Text>
						)}
					</View>
					{entry.nameTaken ? (
						<TextField
							autoCapitalize="sentences"
							invalid={sameCategoryName(newName(entry), entry.title)}
							label={tg("name")}
							maxLength={CATEGORY_NAME_MAX}
							onChangeText={(text) =>
								setTyped((all) => ({ ...all, [entry.clientId]: text }))
							}
							value={newName(entry)}
						/>
					) : null}
					{entry.nameTaken && sameCategoryName(newName(entry), entry.title) ? (
						<Note tone="attention">{tg("taken")}</Note>
					) : null}
					<View
						style={{
							flexDirection: "row",
							alignItems: "center",
							flexWrap: "wrap",
						}}
					>
						{retrying === entry.clientId ? (
							<LoadingIndicator size={space[6]} />
						) : null}
						{entry.nameTaken ? (
							<TextAction
								accessibilityLabel={`${tg("menu.rename")}, ${name(entry)}`}
								disabled={!renamable(entry)}
								label={tg("menu.rename")}
								onPress={() => renameTo(entry, newName(entry))}
							/>
						) : null}
						{entry.gone || !entry.retryable ? null : (
							<TextAction
								accessibilityLabel={`${tc("retry")}, ${name(entry)}`}
								label={tc("retry")}
								onPress={() => tryAgain(entry)}
							/>
						)}
						<TextAction
							accessibilityLabel={`${t("sync.discard")}, ${name(entry)}`}
							label={t("sync.discard")}
							onPress={async () => {
								await discard(entry.clientId);
								toast.show({
									message: t("toast.discarded", { title: name(entry) }),
								});
							}}
							tone="danger"
						/>
					</View>
					{said && about === entry.clientId ? (
						<Text variant="small">{said}</Text>
					) : null}
				</View>
			))}
		</View>
	);
}
