import type { PreviewResult } from "@retrospend/api-contract";
import { useState } from "react";
import { useTranslations } from "use-intl";
import {
	type ProtectionLifecycle,
	useLifecycle,
} from "@/protection/lifecycle-context";
import { Button } from "@/ui/Button";
import { Sheet } from "@/ui/Sheet";
import { TextAction } from "@/ui/TextAction";
import { useToast } from "@/ui/Toast";
import { ChangesBlock } from "./ChangesBlock";
import { announceEntryChange } from "./events";
import { refusalOf } from "./issueKinds";

const failed = { ok: false, reason: "failed", detail: undefined } as const;

/**
 * Keep, for a choice a restored server lost: what it changes is shown before it
 * is written, by a dry run of the same write, and the toast after it takes it
 * out again. A choice that cannot be kept says why, and opens nothing.
 */
export function KeepAction({
	id,
	name,
	disabled,
}: {
	id: string;
	name: string;
	disabled: boolean;
}) {
	const t = useTranslations("protection.issues");
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.composer");
	const tw = useTranslations("mobile.budget.write");
	const lifecycle = useLifecycle();
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const [visible, setVisible] = useState(false);
	// Stays while the sheet slides away.
	const [diff, setDiff] = useState<PreviewResult | null>(null);

	/** One call of the store; it answers, whatever goes wrong. */
	async function ask<T>(job: (on: ProtectionLifecycle) => Promise<T>) {
		if (!lifecycle || busy) return null;
		setBusy(true);
		const answer = await job(lifecycle).catch(() => failed);
		setBusy(false);
		return answer;
	}
	const sayWhy = (detail: string | undefined, otherwise: string) => {
		const refusal = refusalOf(detail);
		toast.show({ message: refusal ? t(refusal) : otherwise });
	};

	async function open() {
		const answer = await ask((on) => on.previewKeep(id));
		if (answer?.ok) {
			setDiff(answer.diff);
			setVisible(true);
		} else if (answer) sayWhy(answer.detail, ts("sync.retryFailed"));
	}
	async function keep() {
		const answer = await ask((on) => on.retry(id));
		if (!answer) return;
		setVisible(false);
		announceEntryChange();
		if (!answer.ok) return sayWhy(answer.detail, ts("sync.retryFailed"));
		const { undo } = answer;
		toast.show({
			message: t("kept", { name }),
			undo: undo
				? { label: tc("undo"), onUndo: () => void takeOut(undo) }
				: undefined,
		});
	}
	async function takeOut(token: string) {
		const answer = await lifecycle?.undoKeep(token).catch(() => failed);
		announceEntryChange();
		if (answer?.ok) toast.show({ message: tw("undone") });
		else sayWhy(answer?.detail, tw("undoError"));
	}

	return (
		<>
			<TextAction
				accessibilityLabel={`${t("keep")}, ${name}`}
				disabled={busy || disabled}
				label={t("keep")}
				onPress={() => void open()}
			/>
			<Sheet
				footer={
					<>
						<Button
							label={tc("cancel")}
							onPress={() => setVisible(false)}
							variant="text"
						/>
						<Button
							busy={busy}
							disabled={busy}
							label={t("keep")}
							onPress={() => void keep()}
							variant="filled"
						/>
					</>
				}
				onClose={() => setVisible(false)}
				title={t("keepTitle", { name })}
				visible={visible}
			>
				{diff ? (
					<ChangesBlock idle="" state={{ status: "ready", diff }} />
				) : null}
			</Sheet>
		</>
	);
}
