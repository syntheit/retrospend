import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { Note } from "@/features/write/parts";
import { WriteKept } from "@/features/write/useMoneyWrite";
import { useResetOnOpen } from "@/features/write/useResetOnOpen";
import { openingOf, useWriteIds } from "@/features/write/writeKeys";
import type { SheetDetent } from "@/ui/Sheet";
import { envelopeEditsAhead } from "./deviceEnvelopeEdits";
import { TextField } from "./fields";
import { mergeBody } from "./moreBodies";
import { EnvelopePick, EnvelopesPick } from "./pickers";
import { type BudgetMonth, envelopesOf } from "./source";
import { FormSheet, WriteForm } from "./WriteSheet";

/**
 * Combine envelopes: pick the one that stays, then the ones that go into it.
 * Their money, categories, rules and targets move to the one that stays; the
 * dry run lists every envelope and figure it touches, and the toast undoes it.
 * It is the server's write, so it never goes ahead of an edit of either
 * envelope still waiting on the phone: the sheet says so and keeps the draft.
 */
export function MergeSheet({
	data,
	visible,
	detent = "large",
	onClose,
	onDone,
}: {
	data: BudgetMonth;
	visible: boolean;
	/** How tall it rests; the registry sets it (sheetRegistry.tsx). */
	detent?: SheetDetent;
	onClose: () => void;
	onDone: () => void;
}) {
	const t = useTranslations("mobile.budget.merge");
	const tp = useTranslations("mobile.budget.pick");
	const tr = useTranslations("mobile.recurring.device");
	const { local } = useSession();
	// Which envelope has an edit waiting on the phone, and whether it is parked: said under the fields.
	const [held, setHeld] = useState<{
		kind: "busy" | "blocked";
		envelopeId: string;
	} | null>(null);
	const [stays, setStays] = useState<string | null>(null);
	const [from, setFrom] = useState<ReadonlySet<string>>(new Set());
	const [name, setName] = useState("");
	const all = envelopesOf(data);
	const stayer = all.find((e) => e.id === stays) ?? null;
	const key = `${stays}|${[...from].sort().join(",")}|${name}`;
	const { idFor } = useWriteIds(openingOf(visible));
	useResetOnOpen(visible, () => {
		setStays(null);
		setFrom(new Set());
		setName("");
	});

	// biome-ignore lint/correctness/useExhaustiveDependencies: what the outbox said belongs to the envelopes picked
	useEffect(() => setHeld(null), [key]);

	const body = mergeBody({
		id: idFor("merge"),
		intoId: stays,
		fromIds: [...from],
		name,
		was: stayer?.name ?? null,
	});
	function pickStayer(id: string) {
		setStays(id);
		setFrom((prev) => {
			const next = new Set(prev);
			next.delete(id);
			return next;
		});
	}
	function toggle(id: string) {
		setFrom((prev) => {
			const next = new Set(prev);
			if (!next.delete(id)) next.add(id);
			return next;
		});
	}

	return (
		<FormSheet
			detent={detent}
			onClose={onClose}
			title={t("title")}
			visible={visible}
		>
			<WriteForm
				active={visible}
				data={data}
				idempotencyKey={body?.id ?? null}
				input={body}
				message={() =>
					t("toast", {
						count: body?.fromIds.length ?? 0,
						name: stayer?.name ?? "",
					})
				}
				onClose={onClose}
				onDone={onDone}
				preview={(api, b) => api.budget.previewMergeEnvelopes(b)}
				submitLabel={t("submit")}
				write={async (api, b, key) => {
					const ahead = local
						? await envelopeEditsAhead(local.outbox, [b.intoId, ...b.fromIds])
						: null;
					if (ahead) {
						setHeld(ahead);
						throw new WriteKept();
					}
					return api.budget.mergeEnvelopes(b, {
						context: { idempotencyKey: key },
					});
				}}
			>
				<Note>{t("lead")}</Note>
				<EnvelopePick
					envelopes={all}
					label={t("stays")}
					onChange={(id) => id !== null && pickStayer(id)}
					placeholder={tp("envelope")}
					value={stays}
				/>
				{stays ? (
					<>
						<EnvelopesPick
							envelopes={all.filter((e) => e.id !== stays)}
							label={t("from")}
							onToggle={toggle}
							selected={from}
						/>
						<TextField
							autoCapitalize="sentences"
							label={t("name")}
							maxLength={64}
							onChangeText={setName}
							value={name || stayer?.name || ""}
						/>
					</>
				) : null}
				{held ? (
					<Note tone="attention">
						{tr(held.kind, {
							title:
								all.find((e) => e.id === held.envelopeId)?.name ??
								stayer?.name ??
								"",
						})}
					</Note>
				) : null}
			</WriteForm>
		</FormSheet>
	);
}
