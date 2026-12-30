import { useTranslations } from "use-intl";
import type { SheetSay } from "@/features/settings/protection/SheetToast";
import { useExportFlow } from "@/features/settings/protection/useExportFlow";
import {
	exportFile,
	removeFile,
} from "@/features/settings/security/exportFiles";
import { useTheme } from "@/theme";
import { LoadingIndicator } from "@/ui/LoadingIndicator";
import { TextAction } from "@/ui/TextAction";
import type { SetAside } from "./setAside";

/** Every row of a choice: what was lost of it, and the row as this phone had it, or for a deletion the one that was deleted. */
export const recordsOf = ({ rows }: Pick<SetAside, "rows">): string =>
	JSON.stringify(
		rows.map(({ table, change, columns, mine, was }) => ({
			table,
			change,
			...(columns && { columns }),
			row: mine ?? was,
		})),
	);

/**
 * A choice as a file, while protection is off: the one way to what can't be kept
 * then, and beside Keep for what the server may refuse. `say` and `onOut`: as
 * `sheet` and `onOut` in useExportFlow.ts.
 */
export function ExportChoiceAction({
	issue,
	name,
	disabled,
	say,
	onOut,
}: {
	issue: SetAside;
	/** What the row is called. */
	name: string;
	disabled: boolean;
	say?: SheetSay;
	onOut: () => void;
}) {
	const t = useTranslations("protection.issues");
	const { busy, blocked, run } = useExportFlow({ sheet: say, onOut });
	const { space } = useTheme();
	const make = async () => {
		const file = exportFile("records.json");
		try {
			file.create({ overwrite: true });
			await file.write(recordsOf(issue));
		} catch (error) {
			// Half of it may be there.
			removeFile(file);
			throw error;
		}
		return {
			file,
			kind: { mimeType: "application/json", UTI: "public.json" },
		};
	};
	return (
		<>
			{busy ? <LoadingIndicator size={space[6]} /> : null}
			<TextAction
				accessibilityLabel={`${t("export")}, ${name}`}
				disabled={disabled || blocked}
				label={t("export")}
				onPress={() => run(make)}
			/>
		</>
	);
}
