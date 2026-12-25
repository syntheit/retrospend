import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useSignOut } from "@/features/account/useSignOut";
import { useTheme } from "@/theme";
import { EmptyState } from "@/ui/EmptyState";
import { TextAction } from "@/ui/TextAction";

/**
 * The whole app while the phone's store cannot be opened: who is signed in is
 * not known, so nothing else can show. Signing out is the way on when it never
 * opens again; it says first that unsent changes may be lost.
 */
export function StoreNotOpen({ onRetry }: { onRetry: () => void }) {
	const t = useTranslations("mobile.common");
	const ta = useTranslations("mobile.account");
	const signOut = useSignOut();
	const { color } = useTheme();
	return (
		<View
			style={{
				flex: 1,
				alignItems: "center",
				justifyContent: "center",
				backgroundColor: color.bg,
			}}
		>
			<EmptyState
				actionLabel={t("retry")}
				onAction={onRetry}
				title={t("storeError")}
			/>
			<TextAction label={ta("signOut")} onPress={() => void signOut()} />
		</View>
	);
}
