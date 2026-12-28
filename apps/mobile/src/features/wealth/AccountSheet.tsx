import { changedFields, rebaseEdit } from "@retrospend/domain/edit-rebase";
import { draftFromMinor } from "@retrospend/domain/parse";
import { savedState } from "@retrospend/domain/save-outcome";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { useTranslations } from "use-intl";
import { newClientId } from "@/data/ids";
import { useSheetRead } from "@/features/budget/useSheetRead";
import { useCurrencyChoices } from "@/features/entry/currencyChoices";
import { PreviewChanges } from "@/features/read/PreviewChanges";
import { useMoneyText } from "@/features/read/useMoneyText";
import { useOfflineDryRun } from "@/features/recurring/useSettle";
import { minorOf, readAmount } from "@/features/write/amount";
import { Note, SheetBody, useAmountLocale } from "@/features/write/parts";
import { UNKEPT } from "@/features/write/sentWrite";
import { useMoneyWrite } from "@/features/write/useMoneyWrite";
import { useUnsure } from "@/features/write/useUnsure";
import { noSession, useApi, WriteFrame } from "@/features/write/WriteFrame";
import { useWriteIds } from "@/features/write/writeKeys";
import { isGone, isStale, isTaken } from "@/lib/failure";
import { useTheme } from "@/theme";
import { AmountField, FixedCurrency } from "@/ui/AmountField";
import { CurrencyPicker } from "@/ui/CurrencyPicker";
import { Picker, WheelField } from "@/ui/Picker";
import { Sheet } from "@/ui/Sheet";
import { SwitchRow } from "@/ui/SwitchRow";
import { FieldLabel, TextField } from "@/ui/TextField";
import {
	ACCOUNT_TYPES,
	type AccountForm,
	aprInvalid,
	createBody,
	dueDayOptions,
	editBody,
	emptyForm,
	formOf,
	type NamedUpdateBody,
	updateBody,
} from "./accountBody";
import { previewAccountForm, writeAccountForm } from "./accountDeviceWrites";
import { isLiability } from "./accounts";
import {
	ACCOUNT,
	type AccountField,
	accountDiffers,
	MovedAccountNote,
} from "./movedAccount";
import { RateTypeChips } from "./RateTypeChips";
import { rateTypesOf } from "./rateType";
import type { Account, CurrencyInfo } from "./source";
import {
	useAccountEdits,
	useOpenedAccount,
	useWealthDevice,
	useWealthEnd,
} from "./useWealthDevice";

/** USD is the rate table's base; any other foreign currency needs a stored rate. */
export function isRated(
	currency: string,
	home: string,
	catalog: readonly CurrencyInfo[],
): boolean {
	if (currency === home || currency === "USD") return true;
	return (catalog.find((c) => c.code === currency)?.rateTypes.length ?? 0) > 0;
}

/**
 * Add account / Edit account: name, type, currency and balance (on a new
 * account), the rate type when the currency has several, liability terms and
 * Liquid. The dry run shows what net worth would do before Save is on; the
 * toast undoes it. An existing account's balance changes with Update balance,
 * not here. A save nobody can tell of reads the account by its id; a new one
 * that is there after all is edited from then on, its balance included.
 *
 * Under the dev flag, when the server takes Wealth writes from the phone, Save
 * is booked on the device and queued instead: offline it waits in the outbox
 * (an edit starts from the screen's own copy when the fresh read cannot be
 * had, and is checked against its version and balance at send), and Undo
 * takes it out of the outbox or through the server once sent. The server's
 * dry run is still what the sheet shows. With either missing it writes online
 * as ever.
 */
export function AccountSheet({
	account: listed,
	visible,
	home,
	catalog,
	onClose,
	onDone,
}: {
	/** Null adds a new account. */
	account: Account | null;
	visible: boolean;
	home: string;
	catalog: readonly CurrencyInfo[];
	onClose: () => void;
	onDone: () => void;
}) {
	const t = useTranslations("mobile.wealth.account");
	const tOffline = useTranslations("mobile.composer.changes");
	const tw = useTranslations("mobile.wealth");
	const api = useApi();
	const device = useWealthDevice(visible);
	const { offline, track } = useOfflineDryRun();
	const end = useWealthEnd("accounts");
	const money = useMoneyText();
	const locale = useAmountLocale();
	const { space } = useTheme();
	/** The account as it was read again since the sheet opened. */
	const [newer, setNewer] = useState<Account | null>(null);
	const account = newer ?? listed;
	const editing = account !== null;
	const isAdd = listed === null;
	const edits = useAccountEdits(visible && editing);
	const choices = useCurrencyChoices(home);
	const [form, setForm] = useState<AccountForm>(emptyForm(home));
	const [draft, setDraft] = useState("");
	const [minimumDraft, setMinimumDraft] = useState("");
	// Two amounts can be typed here; the keypad sits under the one in hand.
	const [typing, setTyping] = useState<"balance" | "minimum">("balance");
	const active = isAdd ? typing : "minimum";
	const accountId = useRef(newClientId());
	/** The account the form is made on, as a form; null while the sheet is closed. */
	const [made, setMade] = useState<{
		base: string;
		form: AccountForm;
		/** What was changed on it at a press of Save. */
		changed: readonly AccountField[];
	} | null>(null);
	/** The account was read after a save nobody could tell of, and does not have it. */
	const [isFailed, setFailed] = useState(false);
	/** Changed here and elsewhere since the sheet opened; null while it did not change. */
	const [moved, setMoved] = useState<AccountField[] | null>(null);
	// The account on the list can be older than the book: the form starts from a
	// fresh read, and Save stays off until that read is in.
	const read = useSheetRead(
		visible && !isAdd,
		(client) => client.accounts.get({ id: listed?.id ?? "" }),
		listed?.id ?? "",
	);
	// Offline with the device, the screen's own copy stands in for the read: the
	// write is checked against its version and balance at send.
	const source: Account | null =
		newer ??
		(read.status === "ready"
			? read.data
			: device && read.status === "error"
				? listed
				: null);
	const { shown, opened } = useOpenedAccount(device, source, visible);
	const loaded = !editing || shown !== null;
	const base = shown
		? `${shown.id}:${shown.version}:${shown.balance.minor}:${shown.name}`
		: "";

	// biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from the account (or empty) with a fresh id; `base` says the account moved, and then only what the person changed stays
	useEffect(() => {
		if (!visible) {
			setMade(null);
			setMoved(null);
			setNewer(null);
			setFailed(false);
			return;
		}
		// Read again and still the same: what was typed stands.
		if (!loaded || made?.base === base) return;
		const now = shown ? formOf(shown) : emptyForm(home);
		const next =
			made &&
			rebaseEdit(
				ACCOUNT,
				{ opened: made.form, mine: current, now },
				made.changed,
			);
		accountId.current = shown ? shown.id : newClientId();
		setMade({ base, form: now, changed: [] });
		setForm(next?.draft ?? now);
		// Before anything was changed here, the newer one is simply the account.
		if (next && next.kept.length > 0)
			setMoved((m) => [...new Set([...(m ?? []), ...next.both])]);
		const typed = (money: { minor: number; currency: string } | null) =>
			money ? draftFromMinor(money.minor, locale, money.currency) : "";
		if (!next?.kept.includes("balance"))
			setDraft(isAdd && shown ? typed(shown.balance) : "");
		if (!next?.kept.includes("minimumMinor"))
			setMinimumDraft(typed(shown?.minimumPayment ?? null));
		reset();
	}, [visible, base]);

	const entered = readAmount(draft, locale, form.currency);
	const typedMinor = minorOf(entered, true);
	const minimum = readAmount(minimumDraft, locale, form.currency);
	const current: AccountForm = {
		...form,
		minor: isAdd ? typedMinor : form.minor,
		minimumMinor: minimumDraft.trim() === "" ? null : minorOf(minimum),
		minimumInvalid: minimum.state === "invalid",
	};
	const debt = isLiability(form.type);
	const rated = isRated(form.currency, home, catalog);
	const rateTypes = useMemo(
		() => rateTypesOf(catalog, form.currency, home),
		[catalog, form.currency, home],
	);
	const body =
		rated && loaded
			? editing
				? updateBody(current, accountId.current)
				: createBody(current, accountId.current)
			: null;
	const online =
		editing && body && opened && made
			? editBody(body as NamedUpdateBody, opened, made.form, edits)
			: null;
	const { idFor, reset } = useWriteIds(
		body ? JSON.stringify([body, online]) : null,
	);
	const unsure = useUnsure<Account | null>({
		visible,
		read: async (options) => {
			if (!api) throw new Error("No session");
			return api.accounts
				.get({ id: accountId.current }, options)
				.catch((error: unknown) => {
					if (isGone(error)) return null;
					throw error;
				});
		},
		settle: (row) => {
			if (!row || !made) return false;
			const state = savedState(
				ACCOUNT,
				{ opened: made.form, mine: current, now: formOf(row) },
				made.changed,
				row.version === shown?.version,
			);
			if (state === "moved") setNewer(row);
			if (state !== "saved") return state === "moved";
			saved({ undo: null });
			onClose();
			return true;
		},
		onFailed: () => setFailed(true),
	});
	/** Nobody can tell how the last press of Save ended. */
	const isLost = useRef(false);
	/** The account changed since: it is read again, and goes under the form. */
	const orReread = async (error: unknown): Promise<never> => {
		if (isStale(error)) await unsure.reread((row) => row && setNewer(row));
		// An add that arrived after it was looked for.
		if (!editing && isTaken(error)) void unsure.run();
		throw error;
	};

	const flow = useMoneyWrite({
		input: visible && body ? { body, online, form: current } : null,
		idempotencyKey: body ? idFor("write") : null,
		preview: (sent) =>
			api
				? previewAccountForm({
						api,
						device,
						editing,
						...sent,
						track,
					}).catch(orReread)
				: noSession(),
		write: (sent, key) =>
			api
				? writeAccountForm({
						api,
						device,
						editing,
						...sent,
						key,
						opened,
						name: sent.form.name.trim(),
					}).catch(orReread)
				: noSession(),
		onUnsure: () => {
			isLost.current = true;
			void unsure.run();
		},
		isUnsure: unsure.state !== null,
	});

	const set = (patch: Partial<AccountForm>) =>
		setForm((previous) => ({ ...previous, ...patch }));

	function saved(out: object) {
		const name = form.name.trim();
		end(out, {
			device,
			title: name,
			message: t(editing ? "savedToast" : "addedToast", { name }),
			onChanged: onDone,
		});
	}
	async function submit() {
		setFailed(false);
		// After a save nobody can tell of only that very one may go again.
		if (unsure.state && !flow.isSent) return unsure.run();
		const forms = made && { opened: made.form, mine: current };
		if (forms)
			setMade({
				...made,
				changed: changedFields(ACCOUNT, forms, made.changed),
			});
		isLost.current = unsure.state !== null;
		const out = await flow.commit();
		// Refused: nothing of that press was stored.
		if (!out && !isLost.current)
			setMade((m) => (m && m.base === made?.base ? made : m));
		// It reads its row instead, so it is never told of one without an answer.
		if (!out || out === UNKEPT) return;
		saved(out);
		onClose();
	}

	// The M3 dropdown field is 280 wide at least, so it takes a row of its own, as
	// in the other sheets.
	const isStacked = Platform.OS === "android";
	const offlineNote =
		device && offline && flow.status === "failed"
			? tOffline("offline")
			: undefined;
	const lead =
		!editing && typedMinor !== null
			? [
					{
						key: "new",
						label: form.name.trim() || t("name"),
						value: money({ minor: typedMinor, currency: form.currency }),
					},
				]
			: [];

	return (
		<Sheet
			detents={["large"]}
			onClose={onClose}
			title={editing ? t("editTitle") : t("addTitle")}
			visible={visible}
		>
			<SheetBody>
				<WriteFrame
					busy={flow.committing || unsure.state === "checking"}
					changes={
						rated ? (
							<PreviewChanges
								lead={lead}
								message={offlineNote}
								preview={flow.preview}
								status={flow.status}
							/>
						) : (
							<Note tone="attention">
								{t("noRate", { currency: form.currency })}
							</Note>
						)
					}
					failed={flow.commitFailed || (isFailed && "error")}
					onSubmit={submit}
					ready={
						flow.status === "ready" ||
						unsure.state !== null ||
						offlineNote !== undefined
					}
					submitLabel={editing ? t("save") : t("add")}
					unsure={unsure.state}
				>
					{moved && made ? (
						<MovedAccountNote
							both={moved.filter((f) => accountDiffers(f, current, made.form))}
							saved={made.form}
						/>
					) : null}
					<TextField
						autoCapitalize="sentences"
						invalid={form.name !== "" && form.name.trim() === ""}
						label={t("name")}
						onChangeText={(name) => set({ name })}
						placeholder={t("namePlaceholder")}
						value={form.name}
					/>
					<View
						style={{
							flexDirection: isStacked ? "column" : "row",
							gap: space[4],
						}}
					>
						<View style={{ flex: isStacked ? undefined : 1, gap: space[1] }}>
							<FieldLabel>{t("type")}</FieldLabel>
							<Picker
								onChange={(next) => set({ type: next as AccountForm["type"] })}
								options={ACCOUNT_TYPES.map((value) => ({
									value,
									label: tw(`types.${value}`),
								}))}
								value={form.type}
							/>
						</View>
						<View style={{ flex: isStacked ? undefined : 1, gap: space[1] }}>
							<FieldLabel>{t("currency")}</FieldLabel>
							{isAdd ? (
								<View style={{ alignItems: "flex-start" }}>
									<CurrencyPicker
										currencies={catalog.map((c) => c.code)}
										onChange={(code) => set({ currency: code, rateType: null })}
										recent={choices.recent}
										value={form.currency}
										yours={choices.yours}
									/>
								</View>
							) : (
								<FixedCurrency code={form.currency} />
							)}
						</View>
					</View>
					{editing && read.status === "error" && !device ? (
						<Note tone="attention">{t("loadError")}</Note>
					) : null}
					{!isAdd ? (
						loaded ? (
							<Note>
								{t("balanceFixed", {
									amount: money({
										minor: form.minor ?? 0,
										currency: form.currency,
									}),
								})}
							</Note>
						) : null
					) : (
						<AmountField
							allowZero
							currency={form.currency}
							draft={draft}
							entered={entered}
							keypad={active === "balance"}
							label={debt ? t("owed") : t("balance")}
							onDraftChange={setDraft}
							onPress={() => setTyping("balance")}
						/>
					)}
					<RateTypeChips
						onChange={(next) => set({ rateType: next })}
						types={rateTypes}
						value={form.rateType ?? rateTypes[0] ?? null}
					/>
					{debt ? (
						<View style={{ gap: space[4] }}>
							<TextField
								invalid={aprInvalid(form.apr)}
								keyboardType="decimal-pad"
								label={t("apr")}
								onChangeText={(apr) => set({ apr })}
								value={form.apr}
							/>
							<View style={{ gap: space[1] }}>
								<FieldLabel>{t("dueDay")}</FieldLabel>
								<View style={{ alignItems: "flex-start" }}>
									<WheelField
										label={t("dueDay")}
										onChange={(dueDay) => set({ dueDay })}
										options={dueDayOptions(form.dueDay, t("dueDayNone"))}
										value={form.dueDay}
										variant="chip"
									/>
								</View>
							</View>
							<AmountField
								allowZero
								currency={form.currency}
								draft={minimumDraft}
								entered={minimum}
								keypad={active === "minimum"}
								label={t("minimum")}
								onDraftChange={setMinimumDraft}
								onPress={() => setTyping("minimum")}
							/>
						</View>
					) : (
						<SwitchRow
							detail={t("liquidHint")}
							label={t("liquid")}
							onChange={(liquid) => set({ liquid })}
							value={form.liquid}
						/>
					)}
				</WriteFrame>
			</SheetBody>
		</Sheet>
	);
}
