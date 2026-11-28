import { CATEGORY_COLORS } from "@retrospend/api-contract/categories";
import { CATEGORY_ICON_NAMES } from "@retrospend/domain/category-icons";
import { sameCategoryName } from "@retrospend/domain/category-name";
import { categoryTone } from "@retrospend/domain/category-tone";
import type { CategoryRefusalReason } from "@retrospend/engine/device";
import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { newClientId } from "@/data/ids";
import { Note } from "@/features/write/parts";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { categoryColor, Glyph } from "@/ui/Glyph";
import { Sheet, useSheetBodySize } from "@/ui/Sheet";
import { SwitchRow } from "@/ui/SwitchRow";
import { FieldLabel, TextField } from "@/ui/TextField";
import { useToast } from "@/ui/Toast";
import { Choice } from "./Choice";
import {
	createCategoryOnDevice,
	writeCategoryOnDevice,
} from "./deviceCategories";
import {
	type Category,
	type CategoryColor,
	type CategoryDraft,
	changesOf,
	draftOf,
	draftValid,
	seenOf,
} from "./source";
import { useCategoryDevice, useCategoryEnd } from "./useCategoryDevice";

/**
 * Add or edit a category: name, color (one of the 21 shared slots) and icon
 * (the shared set). Each choice shows the glyph the web draws; the color
 * name is the accessibility label. Saves at once and says so in a toast. The
 * name is saved as typed and is taken by the domain's rule (spaces at either
 * end do not count, case does).
 *
 * Under the dev flag, when the server takes category writes from the phone,
 * Save is booked on the device and queued instead: offline it waits in the
 * outbox, an edit is checked against the version the list showed, and the
 * toast's Undo takes it out of the outbox or through the server once sent.
 * With either missing it writes online as ever.
 */
export function CategorySheet({
	category,
	all,
	visible,
	onClose,
	onDone,
}: {
	/** Null adds a new category. */
	category: Category | null;
	all: readonly Category[];
	visible: boolean;
	onClose: () => void;
	onDone: () => void;
}) {
	const t = useTranslations("mobile.settings.categories");
	const tc = useTranslations("mobile.common");
	const tr = useTranslations("mobile.recurring.device");
	const { api } = useSession();
	const device = useCategoryDevice(visible);
	const end = useCategoryEnd();
	const toast = useToast();
	const { color, size, space } = useTheme();
	const body = useSheetBodySize({ footer: true });
	const [draft, setDraft] = useState<CategoryDraft>(draftOf(category));
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	// What the device refused (a name taken by a write only it holds, "Sync first"): said here, never written online.
	const [refusal, setRefusal] = useState<{
		reason: CategoryRefusalReason;
		name: string;
	} | null>(null);
	// Why the device queued nothing (a send in flight, a parked write, no version): said in the sheet, which stays open with the draft.
	const [held, setHeld] = useState<"busy" | "blocked" | "unreadable" | null>(
		null,
	);
	const key = useRef(newClientId());

	// biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from the saved values with a fresh write key
	useEffect(() => {
		if (!visible) return;
		setDraft(draftOf(category));
		setFailed(false);
		setRefusal(null);
		setHeld(null);
		key.current = newClientId();
	}, [visible]);

	const taken =
		all.some(
			(c) => c.id !== category?.id && sameCategoryName(c.name, draft.name),
		) ||
		(refusal?.reason === "name_taken" &&
			sameCategoryName(refusal.name, draft.name));
	const changes = category ? changesOf(draft, category) : null;
	const ready =
		draftValid(draft) &&
		!taken &&
		(changes === null || Object.keys(changes).length > 0);
	const set = (patch: Partial<CategoryDraft>) =>
		setDraft((previous) => ({ ...previous, ...patch }));
	const tone = categoryTone(draft.color);
	const accent = categoryColor(color, tone);

	async function save() {
		if (!api || busy || !ready) return;
		setBusy(true);
		setFailed(false);
		setRefusal(null);
		setHeld(null);
		const options = { context: { idempotencyKey: key.current } };
		try {
			if (device) {
				const answer = category
					? await writeCategoryOnDevice({
							device,
							id: category.id,
							changes: changes ?? {},
							opened: seenOf(category),
							title: draft.name,
						})
					: await createCategoryOnDevice(device, {
							// The write key doubles as the category's id, so a second press resumes the first.
							id: key.current,
							name: draft.name,
							color: draft.color,
							...(draft.icon ? { icon: draft.icon } : {}),
							excludeByDefault: draft.excludeByDefault,
						});
				if (answer.settled === "refused") {
					// The store already holds this id: a new id on the next press.
					if (answer.reason === "id_taken") {
						key.current = newClientId();
						setFailed(true);
					} else setRefusal({ reason: answer.reason, name: draft.name });
					return;
				}
				// Nothing was queued: the draft stays, with a line that says why.
				if (
					answer.settled === "busy" ||
					answer.settled === "blocked" ||
					answer.settled === "unreadable"
				) {
					setHeld(answer.settled);
					return;
				}
				if (answer.settled !== "online") {
					end(answer, {
						device,
						title: draft.name,
						message: t("saved", { name: draft.name }),
						onChanged: onDone,
					});
					onClose();
					return;
				}
			}
			if (category) {
				await api.categories.update({ id: category.id, ...changes }, options);
			} else {
				await api.categories.create(
					{
						name: draft.name,
						color: draft.color,
						...(draft.icon ? { icon: draft.icon } : {}),
						excludeByDefault: draft.excludeByDefault,
					},
					options,
				);
			}
			toast.show({ message: t("saved", { name: draft.name }) });
			onDone();
			onClose();
		} catch {
			setFailed(true);
		} finally {
			setBusy(false);
		}
	}

	return (
		<Sheet
			detents={["large"]}
			footer={
				<Button
					busy={busy}
					disabled={busy || !ready}
					label={busy ? tc("saving") : tc("save")}
					onPress={save}
				/>
			}
			onClose={onClose}
			title={category ? t("editTitle") : t("addTitle")}
			visible={visible}
		>
			<ScrollView
				contentContainerStyle={{ gap: space[4], paddingBottom: space[4] }}
				keyboardShouldPersistTaps="handled"
				style={{ height: body.height }}
			>
				<TextField
					autoCapitalize="sentences"
					invalid={taken}
					label={t("name")}
					onChangeText={(name) => set({ name })}
					value={draft.name}
				/>
				{taken ? <Note tone="attention">{t("taken")}</Note> : null}
				<View style={{ gap: space[2] }}>
					<FieldLabel>{t("color")}</FieldLabel>
					<View
						style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}
					>
						{CATEGORY_COLORS.map((name: CategoryColor, index) => (
							<Choice
								fill={categoryColor(color, categoryTone(name))}
								key={name}
								label={t("colorLabel", { n: index + 1 })}
								onPress={() => set({ color: name })}
								selected={draft.color === name}
								shape="swatch"
							/>
						))}
					</View>
				</View>
				<View style={{ gap: space[2] }}>
					<FieldLabel>{t("icon")}</FieldLabel>
					<View
						style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1] }}
					>
						{CATEGORY_ICON_NAMES.map((name) => (
							<Choice
								key={name}
								label={t("iconLabel", { name })}
								onPress={() => set({ icon: name })}
								selected={draft.icon === name}
								shape="icon"
							>
								<Glyph color={accent} name={name} size={size.icon.phone} />
							</Choice>
						))}
					</View>
				</View>
				<SwitchRow
					detail={t("excludeHint")}
					label={t("exclude")}
					onChange={(excludeByDefault) => set({ excludeByDefault })}
					value={draft.excludeByDefault}
				/>
				{held || refusal?.reason === "sync_first" ? (
					<Note tone="attention">
						{tr(held ?? "unreadable", { title: category?.name ?? draft.name })}
					</Note>
				) : null}
				{failed ? <Note tone="attention">{t("saveError")}</Note> : null}
			</ScrollView>
		</Sheet>
	);
}
