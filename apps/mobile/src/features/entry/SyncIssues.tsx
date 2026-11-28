import { CATEGORY_NAME_MAX } from "@retrospend/api-contract/categories";
import { sameCategoryName } from "@retrospend/domain/category-name";
import { useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { PARKED_CATEGORY, PARKED_CHAIN_LOST } from "@/data/outbox-chain";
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
import { type RebaseOffer, useParkedEntries } from "./parked";
import { type ParkedEntry, rebases } from "./parked-entry";
import { changeLines } from "./preview";
import {
	PARKED_ACCOUNT_CHANGED,
	PARKED_CATEGORY_CHANGED,
	PARKED_STAMP,
	RECURRING_ALREADY_POSTED,
	RECURRING_CHANGED,
} from "./send";

/** What the row says: another device changed or deleted it, an earlier change never synced, it waits for its category, or the server refused it. */
const lineOf = (entry: ParkedEntry) =>
	entry.gone
		? "sync.deleted"
		: entry.reason === PARKED_CATEGORY
			? "sync.waiting"
			: entry.reason === PARKED_STAMP ||
					entry.reason === PARKED_ACCOUNT_CHANGED ||
					entry.reason === PARKED_CATEGORY_CHANGED ||
					entry.reason === RECURRING_CHANGED ||
					entry.reason === RECURRING_ALREADY_POSTED
				? "sync.changed"
				: entry.reason === PARKED_CHAIN_LOST
					? "sync.lost"
					: "sync.refused";

/**
 * "Couldn't sync": entries the server refused, kept on the phone. Each has
 * Try again and Discard; a row another device deleted has Discard only.
 * Try again on a row another device changed saves your change over the newer
 * version, after a dry run of it. Nothing shows when nothing is parked, so
 * Home, Activity and the composer can all put it at their top.
 */
export function SyncIssues({ padded }: { padded?: boolean }) {
	const t = useTranslations("mobile.composer");
	const td = useTranslations("mobile.composer.delete");
	const tr = useTranslations("mobile.recurring");
	const tc = useTranslations("mobile.common");
	const tg = useTranslations("mobile.settings.categories");
	const { space } = useTheme();
	const { format } = useFormatMoney();
	const { money, marked } = useChangeWords();
	const label = useFigureLabel();
	const toast = useToast();
	const { entries, retry, rebase, rename, discard } = useParkedEntries();
	// The new name typed for a category the server refused for its name, by entry.
	const [typed, setTyped] = useState<Record<string, string>>({});
	// The entry being sent again: Android shows the loading indicator beside it.
	const [retrying, setRetrying] = useState<string | null>(null);
	if (entries.length === 0) return null;
	/** A delete names the row by id only: it reads as the delete it is. */
	const name = (entry: ParkedEntry) => entry.title || td("button");

	/** The dry run as the alert's one line: the first place that moves, and how many more. */
	function previewLine(offer: RebaseOffer): string | undefined {
		const [first, ...rest] = changeLines(offer.diff).moved;
		if (!first) return undefined;
		const figure = `${label(first.figure).name} ${marked(money(first.delta, "exceptZero"), first.approx)}`;
		return rest.length > 0
			? t("changes.oneLineMore", { figure, count: rest.length })
			: figure;
	}

	const newName = (entry: ParkedEntry) => typed[entry.clientId] ?? entry.title;
	/** A name that is not blank, fits, and is not the one the server refused. */
	const renamable = (entry: ParkedEntry) => {
		const text = newName(entry);
		return categoryNameValid(text) && !sameCategoryName(text, entry.title);
	};

	/** The way out of a name taken: the same write under the name typed, back in line. */
	async function renameTo(entry: ParkedEntry, text: string) {
		const result = await rename(entry.clientId, text);
		announceEntryChange();
		if (result.status === "renamed") return;
		// Refused: the device holds that name too. Otherwise the entry is no longer waiting on a name.
		toast.show({
			message:
				result.status === "refused" ? tg("taken") : t("sync.retryFailed"),
		});
	}

	async function tryAgain(entry: ParkedEntry) {
		if (retrying !== null) return;
		setRetrying(entry.clientId);
		try {
			const rebased = rebases(entry);
			// A write that met a newer row is shown against that row first.
			const offer = rebased ? await rebase(entry.clientId) : null;
			if (rebased && !offer) {
				toast.show({ message: t("sync.retryFailed") });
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
								if (!sent) toast.show({ message: t("sync.retryFailed") });
							},
						},
					],
				);
				return;
			}
			const sent = await retry(entry.clientId);
			announceEntryChange();
			if (!sent) toast.show({ message: t("sync.retryFailed") });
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
			<Text accessibilityRole="header" tone="attention" variant="section">
				{t("sync.title")}
			</Text>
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
						<Text tone="fg2" variant="small">
							{t(lineOf(entry))}
						</Text>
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
				</View>
			))}
		</View>
	);
}
