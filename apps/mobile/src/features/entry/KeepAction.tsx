import type { PreviewResult } from "@retrospend/api-contract";
import { useEffect, useRef, useState } from "react";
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
import { shownOf } from "./preview";

const failed = { ok: false, reason: "failed", detail: undefined } as const;

/**
 * Keep, for a choice a restored server lost, or a period that ended: what it changes is shown before it
 * is written, by a dry run of the same write, and the toast after it takes it
 * out again. The rows may change while the sheet is open, so Keep asks once
 * more, and what is not on the sheet is shown there first. A choice that cannot
 * be kept says why, and leaves no sheet. Where the choice was a removal,
 * keeping it deletes, so every word says Delete.
 */
export function KeepAction({
	id,
	name,
	removal = false,
	disabled,
	tell,
}: {
	id: string;
	/** What the person called it; null when it has no name of its own. */
	name: string | null;
	removal?: boolean;
	disabled: boolean;
	/** Says why it was not kept, where the person sees it. The toast after a Keep has its Undo, and the row is gone by then. */
	tell: (message: string) => void;
}) {
	const t = useTranslations("protection.issues");
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.composer");
	const tw = useTranslations("mobile.budget.write");
	const verb = removal ? t("delete") : t("keep");
	const title = removal
		? name === null
			? t("deleteThis")
			: t("deleteTitle", { name })
		: name === null
			? t("keepThis")
			: t("keepTitle", { name });
	const done = removal
		? name === null
			? t("deletedThis")
			: t("deleted", { name })
		: name === null
			? t("keptThis")
			: t("kept", { name });
	const lifecycle = useLifecycle();
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	// A second tap can land before the first one's `busy` is drawn.
	const asking = useRef(false);
	const [visible, setVisible] = useState(false);
	// Stays while the sheet slides away.
	const [diff, setDiff] = useState<PreviewResult | null>(null);

	/** The choice whose sheet is open, as of now and not of a render. */
	const shownFor = useRef<string | null>(null);
	const close = () => {
		shownFor.current = null;
		setVisible(false);
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: another choice closes the sheet of this one
	useEffect(
		() => () => {
			shownFor.current = null;
			setVisible(false);
		},
		[id],
	);

	/** One call of the store; it answers, whatever goes wrong. */
	async function ask<T>(job: (on: ProtectionLifecycle) => Promise<T>) {
		if (!lifecycle || asking.current) return null;
		asking.current = true;
		setBusy(true);
		const answer = await job(lifecycle).catch(() => failed);
		asking.current = false;
		setBusy(false);
		return answer;
	}
	const why = (detail: string | undefined, otherwise: string) => {
		const refusal = refusalOf(detail, removal);
		return refusal ? t(refusal) : otherwise;
	};

	const refused = (detail: string | undefined) => {
		close();
		tell(why(detail, ts("sync.retryFailed")));
	};

	async function open() {
		const answer = await ask((on) => on.previewKeep(id));
		if (!answer) return;
		if (!answer.ok) return refused(answer.detail);
		setDiff(answer.diff);
		shownFor.current = id;
		setVisible(true);
	}
	async function keep() {
		// Only what the sheet says, or a press would redraw the same sheet.
		const said = (of: PreviewResult) => JSON.stringify(shownOf(of));
		const shown = diff && said(diff);
		const answer = await ask(async (on) => {
			const now = await on.previewKeep(id).catch(() => failed);
			// Cancelled, swiped away or gone meanwhile: nothing is written or said.
			if (shownFor.current !== id) return null;
			if (!now.ok || said(now.diff) !== shown) return now;
			return on.retry(id, "set_aside");
		});
		if (!answer) return;
		if (!answer.ok) {
			announceEntryChange();
			return refused(answer.detail);
		}
		if ("diff" in answer) return setDiff(answer.diff);
		close();
		announceEntryChange();
		const { undo } = answer;
		toast.show({
			message: done,
			undo: undo
				? { label: tc("undo"), onUndo: () => takeOut(undo) }
				: undefined,
		});
	}
	async function takeOut(token: string) {
		const answer = await lifecycle?.undoKeep(token).catch(() => failed);
		announceEntryChange();
		if (answer?.ok) toast.show({ message: tw("undone") });
		else toast.show({ message: why(answer?.detail, tw("undoError")) });
		// The store's refusals have words of their own; none of them is busy.
		return false as const;
	}

	return (
		<>
			<TextAction
				accessibilityLabel={`${verb}, ${name ?? t("change")}`}
				disabled={busy || disabled}
				label={verb}
				onPress={() => void open()}
				tone={removal ? "danger" : "brand"}
			/>
			<Sheet
				footer={
					<>
						<Button label={tc("cancel")} onPress={close} variant="text" />
						<Button
							busy={busy}
							disabled={busy}
							label={verb}
							onPress={() => void keep()}
							variant={removal ? "danger" : "filled"}
						/>
					</>
				}
				footerApart={removal}
				onClose={close}
				title={title}
				visible={visible}
			>
				{diff ? (
					<ChangesBlock idle="" state={{ status: "ready", diff }} />
				) : null}
			</Sheet>
		</>
	);
}
