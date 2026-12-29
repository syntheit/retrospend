import { useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { useReadableQuestion } from "@/features/settings/protection/useReadableQuestion";
import {
	exportFile,
	shareThenDelete,
} from "@/features/settings/security/exportFiles";
import { saveFile } from "@/lib/share";
import { TextAction } from "@/ui/TextAction";
import { useToast } from "@/ui/Toast";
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
 * that is the one way to it. `onTried` runs once the file was shared or could
 * not be made.
 */
export function ExportChoiceAction({
	issue,
	name,
	disabled,
	onTried,
}: {
	issue: SetAside;
	/** What the row is called. */
	name: string;
	disabled: boolean;
	onTried: () => void;
}) {
	const t = useTranslations("protection.page");
	const toast = useToast();
	const ask = useReadableQuestion();
	const [busy, setBusy] = useState(false);
	const making = useRef(false);

	async function run() {
		if (making.current || !(await ask())) return;
		making.current = true;
		setBusy(true);
		const file = exportFile("records.json");
		try {
			const saved = await shareThenDelete(file, async () => {
				file.create({ overwrite: true });
				await file.write(recordsOf(issue));
				return saveFile(file, {
					mimeType: "application/json",
					UTI: "public.json",
				});
			});
			if (saved) toast.show({ message: t("exported") });
		} catch {
			toast.show({ message: t("exportFailed") });
		} finally {
			making.current = false;
			setBusy(false);
			onTried();
		}
	}

	return (
		<TextAction
			accessibilityLabel={`${t("export")}, ${name}`}
			disabled={disabled || busy}
			label={t("export")}
			onPress={() => void run()}
		/>
	);
}
