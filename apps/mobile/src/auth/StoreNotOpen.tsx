import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useTheme } from "@/theme";
import { EmptyState } from "@/ui/EmptyState";

/** The whole app while the phone's store cannot be opened: who is signed in is not known, so nothing else can show. */
export function StoreNotOpen({ onRetry }: { onRetry: () => void }) {
	const t = useTranslations("mobile.common");
	const { color } = useTheme();
	return (
		<View
			style={{ flex: 1, justifyContent: "center", backgroundColor: color.bg }}
		>
			<EmptyState
				actionLabel={t("retry")}
				onAction={onRetry}
				title={t("storeError")}
			/>
		</View>
	);
}
