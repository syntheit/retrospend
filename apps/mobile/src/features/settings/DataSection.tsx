import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useTheme } from "@/theme";
import { ListGroup, ListRow } from "@/ui/List";
import { LoadingIndicator } from "@/ui/LoadingIndicator";
import { Text } from "@/ui/Text";
import { useToast } from "@/ui/Toast";
import { Block, SettingsPage } from "./parts";
import { useProtectedExport } from "./protection/useProtectedExport";
import { type DataKind, useDataExport } from "./security/useDataExport";

const DATA_KINDS: DataKind[] = ["data", "expenses", "wealth"];

/**
 * Data: each export lands in the share sheet. For a protected account the
 * server has no files to make, so the phone's own export stands in for
 * Everything, and the row of the expenses says that they are in it.
 */
export function DataSection() {
	const t = useTranslations("mobile.settings.data");
	const toast = useToast();
	const { space } = useTheme();
	const exporter = useDataExport();
	const own = useProtectedExport();

	async function runExport(kind: DataKind) {
		const ok = await exporter.run(kind);
		if (!ok) toast.show({ message: t("failed") });
	}

	/** What the row's end says while nothing is made. */
	function endOf(kind: DataKind): string {
		if (exporter.locked && kind !== "wealth") {
			if (!own) return exporter.locked;
			if (kind === "expenses") return t("inEverything");
		}
		return t(`formats.${kind}`);
	}

	return (
		<SettingsPage>
			<Block>
				<ListGroup>
					{DATA_KINDS.map((kind) => {
						const onPhone = exporter.locked && kind !== "wealth" ? own : null;
						const isBusy =
							exporter.busy === kind || (kind === "data" && own?.busy);
						return (
							<ListRow
								disabled={Boolean(exporter.busy) || own?.blocked}
								end={
									isBusy ? (
										<View
											style={{
												flexDirection: "row",
												alignItems: "center",
												gap: space[2],
											}}
										>
											<LoadingIndicator size={space[6]} />
											<Text tone="fg2">{t("preparing")}</Text>
										</View>
									) : (
										<Text tone="fg2">{endOf(kind)}</Text>
									)
								}
								key={kind}
								onPress={onPhone ? onPhone.run : () => void runExport(kind)}
								title={t(`kinds.${kind}`)}
							/>
						);
					})}
				</ListGroup>
			</Block>
		</SettingsPage>
	);
}
