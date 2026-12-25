import { useEffect, useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { ChangesBlock } from "@/features/entry/ChangesBlock";
import {
	type ProtectionLifecycle,
	useLifecycle,
	type WithoutPreview,
} from "@/protection/lifecycle-context";
import { useTheme } from "@/theme";
import { LoadingIndicator } from "@/ui/LoadingIndicator";
import { Text } from "@/ui/Text";
import type { Reason, Run } from "./run";

type Answer = Awaited<
	ReturnType<NonNullable<ProtectionLifecycle["previewWithout"]>>
>;

/**
 * What turning off without the lost records changes, asked again for every
 * step that shows it. Null while it is asked, and for any other step.
 */
export function useWithoutPreview(
	run: Run | null,
): { preview: WithoutPreview } | { reason: Reason } | null {
	const lifecycle = useLifecycle();
	const step =
		run?.phase === "confirm" && run.direction === "without" ? run : null;
	const [held, setHeld] = useState<{ of: Run; answer: Answer } | null>(null);
	useEffect(() => {
		if (!step) return;
		const failed = { ok: false, reason: "failed" } as const;
		void Promise.resolve(lifecycle?.previewWithout?.())
			.catch(() => failed)
			.then((answer) => setHeld({ of: step, answer: answer ?? failed }));
	}, [step, lifecycle]);
	if (!step || held?.of !== step) return null;
	const { answer } = held;
	return answer.ok ? { preview: answer.preview } : { reason: answer.reason };
}

/** Why it ended, when all that is left is going on without the lost records, and what to try before. */
export function WithoutOffer({ update }: { update: boolean }) {
	const t = useTranslations("protection.without");
	const { space } = useTheme();
	return (
		<View style={{ gap: space[2] }}>
			<Text accessibilityRole="alert">{t("cantOpen")}</Text>
			{update ? <Text>{t("update")}</Text> : null}
			<Text>{t("others")}</Text>
		</View>
	);
}

/** A change that is a sentence and has no figure. */
export const line = (label: string) => ({ key: label, label, value: "" });

/** What is lost, what goes with it, and the figures before and after. */
export function WithoutChanges({
	preview,
}: {
	preview: WithoutPreview | null;
}) {
	const t = useTranslations("protection");
	const { space } = useTheme();
	if (!preview)
		return (
			<View style={{ alignItems: "center" }}>
				<LoadingIndicator size={space[6]} />
			</View>
		);
	const { lost, along, older, isUnsure } = preview;
	const lines = [
		lost > 0 && t("without.lost", { count: lost }),
		// "More" only where some are known.
		isUnsure && t(lost > 0 ? "without.unsure" : "without.unsureAny"),
		preview.losesBudget && t("without.budget"),
		preview.losesSettings && t("without.settings"),
		along > 0 && t("without.along", { count: along }),
		older > 0 && t("without.older", { count: older }),
		t("without.past"),
		t("turnOff.readable"),
	];
	return (
		<View style={{ gap: space[4] }}>
			{preview.knowsPeriod ? null : (
				<Text weight="semibold">{t("without.noPeriod")}</Text>
			)}
			<ChangesBlock
				first={lines.filter((l) => typeof l === "string").map(line)}
				holds={[line(t("without.balances")), line(t("turnOff.keptSignIn"))]}
				idle=""
				state={{ status: "ready", diff: preview.diff }}
			/>
		</View>
	);
}
