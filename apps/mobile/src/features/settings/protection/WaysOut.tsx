import { router, usePathname } from "expo-router";
import { useTranslations } from "use-intl";
import { useLifecycle } from "@/protection/lifecycle-context";
import { TextAction } from "@/ui/TextAction";
import { protectionRun } from "./run";
import { useProtectedExport } from "./useProtectedExport";
import { useProtectionRun } from "./useProtectionRun";

/** Where the sheet of a run shows (RunSheet.tsx), by both of its paths. */
const PAGES = ["/settings/protection", "/account/protection"];

/**
 * The two ways out of a vault that nothing proves, beside what says so: the
 * export first, the only one that loses nothing, and turning off without the lost
 * records, which asks for the export itself and shows what is lost before it does
 * anything. `inSheet`: the list is in a sheet, which would cover the page of the
 * second one, so there is only the export.
 */
export function WaysOut({
	name,
	disabled,
	inSheet,
}: {
	/** What the listed row is called. */
	name: string;
	disabled: boolean;
	inSheet: boolean;
}) {
	const t = useTranslations("protection");
	const { scope } = useProtectionRun();
	const lifecycle = useLifecycle();
	const exporter = useProtectedExport({ records: true });
	const isOnPage = PAGES.includes(usePathname());
	if (!exporter) return null;
	return (
		<>
			<TextAction
				accessibilityLabel={`${t("page.export")}, ${name}`}
				disabled={disabled || exporter.busy}
				label={t("page.export")}
				onPress={exporter.run}
			/>
			{lifecycle?.turnOffWithout && !inSheet ? (
				<TextAction
					accessibilityLabel={`${t("without.title")}, ${name}`}
					disabled={disabled}
					label={t("without.title")}
					onPress={() => {
						// Refused when another account signed in meanwhile.
						if (protectionRun.show(scope, "without") && !isOnPage)
							router.push("/settings/protection" as never);
					}}
					tone="danger"
				/>
			) : null}
		</>
	);
}
