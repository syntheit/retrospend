import { useTranslations } from "use-intl";
import { useExportFlow } from "@/features/settings/protection/useExportFlow";
import {
	exportFile,
	removeFile,
} from "@/features/settings/security/exportFiles";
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
 * A choice that can't be kept while protection is off, as a file: until it can,
 * that is the one way to it. `onOut`: as in useExportFlow.ts.
 */
export function ExportChoiceAction({
	issue,
	name,
	disabled,
	onOut,
}: {
	issue: SetAside;
	/** What the row is called. */
	name: string;
	disabled: boolean;
	onOut: () => void;
}) {
	const t = useTranslations("protection.issues");
	const { busy, run } = useExportFlow({ onOut });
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
		<TextAction
			accessibilityLabel={`${t("export")}, ${name}`}
			disabled={disabled || busy}
			label={t("export")}
			onPress={() => run(make)}
		/>
	);
}
