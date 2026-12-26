import { useState } from "react";
import { useTranslations } from "use-intl";
import { Note } from "@/features/write/parts";
import type { FormProps } from "@/features/write/WriteFrame";
import { openingOf, useWriteIds } from "@/features/write/writeKeys";
import { GroupPick } from "@/ui/PickLabeled";
import { CategoryList, loadCategories } from "./CategoryList";
import { TextField } from "./fields";
import { type UpdateEnvelopeInput, updateEnvelopeBody } from "./moreBodies";
import { groupChoices } from "./NewEnvelopeSheet";
import { useEnvelopeEditDevice } from "./useEnvelopeEditDevice";
import { useEnvelopeEditWrite } from "./useEnvelopeEditWrite";
import { useSheetRead } from "./useSheetRead";
import { WriteForm } from "./WriteSheet";

/**
 * Rename an envelope or move it to another group. Only what changed is sent;
 * the dry run lists every envelope the edit touches, and the toast undoes it.
 *
 * Under the dev flag, when the server takes envelope edits from the phone, a
 * rename or a regroup is booked on the device and queued (see
 * `useEnvelopeEditWrite`). A change of categories is the server's: it writes
 * online as ever, and never ahead of an edit of this envelope still waiting
 * on the phone (the sheet says so and keeps the draft).
 */
export function EditForm({ data, envelope, onDone, onClose }: FormProps) {
	const t = useTranslations("mobile.budget.editEnvelope");
	const [name, setName] = useState(envelope.name);
	const [group, setGroup] = useState(envelope.groupId ?? "none");
	const groupId = group === "none" ? null : group;
	const was = envelope.categoryIds;
	const [picked, setPicked] = useState<string[]>([...was]);
	const categories = useSheetRead(true, loadCategories);
	const body = updateEnvelopeBody({
		id: "-",
		envelopeId: envelope.id,
		name,
		groupId,
		// Categories are sent once the list is in; before that they are not touched.
		categoryIds: categories.status === "ready" ? picked : undefined,
		was: { name: envelope.name, groupId: envelope.groupId, categoryIds: was },
	});
	const bodyKey = body
		? `${envelope.id}|${name}|${group}|${picked.join(",")}`
		: null;
	const { idFor } = useWriteIds(openingOf());
	const input = body ? { ...body, id: idFor("edit") } : null;
	const shown = name.trim() || envelope.name;
	const message = () => t("toast", { name: shown });
	const wire = useEnvelopeEditWrite<UpdateEnvelopeInput>({
		device: useEnvelopeEditDevice(true),
		opOf: (b) => ({ kind: "updateEnvelope", body: b }),
		online: {
			preview: (api, b) => api.budget.previewUpdateEnvelope(b),
			write: (api, b, key) =>
				api.budget.updateEnvelope(b, { context: { idempotencyKey: key } }),
		},
		inputKey: bodyKey,
		title: shown,
		// The lines say the envelope as it is now, not the draft.
		name: envelope.name,
		message,
		onChanged: onDone,
	});

	return (
		<WriteForm
			data={data}
			done={wire.done}
			idempotencyKey={input?.id ?? null}
			input={input}
			message={message}
			onClose={onClose}
			onDone={onDone}
			preview={wire.preview}
			previewKey={wire.mode}
			quiet={wire.quiet}
			submitLabel={t("submit")}
			write={wire.write}
		>
			<TextField
				autoCapitalize="sentences"
				label={t("name")}
				maxLength={64}
				onChangeText={setName}
				value={name}
			/>
			<GroupPick
				groups={groupChoices(data, t("noGroup"))}
				label={t("group")}
				onChange={setGroup}
				value={group}
			/>
			<Note>{t("categoriesHint")}</Note>
			{categories.status === "ready" ? (
				<CategoryList
					categories={categories.data}
					label={t("categories")}
					onPress={(id) =>
						setPicked((now) =>
							now.includes(id) ? now.filter((x) => x !== id) : [...now, id],
						)
					}
					selected={new Set(picked)}
				/>
			) : null}
			{wire.note ? <Note tone="attention">{wire.note}</Note> : null}
		</WriteForm>
	);
}
