import { useState } from "react";
import {
	type LayoutChangeEvent,
	Platform,
	useWindowDimensions,
	View,
} from "react-native";
import { useTranslations } from "use-intl";
import { useTheme } from "@/theme";
import { Menu } from "@/ui/Menu";
import { Segmented } from "@/ui/Segmented";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import type { MenuItem } from "@/ui/types";
import type { EntryMode } from "./types";

/** Past this text scale, or under this width on Android, the modes take their own row. */
const STACK_SCALE = 1.3;
const STACK_WIDTH = 400;

const widthOf = (e: LayoutChangeEvent) => e.nativeEvent.layout.width;

/**
 * The head of the composer: Cancel at the start and, at the end, the choice
 * between Expense, Income and Transfer. A saved expense has no choice: its
 * title stands there, and the actions menu (Undo changes, Delete) sits at the
 * end. At large text, on a narrow Android phone, and on iOS in a language whose
 * words are too long for the width, the three modes do not fit beside Cancel
 * and sit on a row of their own.
 */
export function ComposerTop({
	mode,
	modes,
	onModeChange,
	onCancel,
	editing,
	actions,
}: {
	mode: EntryMode;
	/** The modes to pick between; fewer than two shows none (an edit). */
	modes: EntryMode[];
	onModeChange: (mode: EntryMode) => void;
	onCancel: () => void;
	editing: boolean;
	/** What the menu at the end holds; none shows no menu. */
	actions: MenuItem[];
}) {
	const t = useTranslations("mobile.composer");
	const tc = useTranslations("mobile.common");
	const { space } = useTheme();
	const { fontScale, width } = useWindowDimensions();
	const choose = !editing && modes.length > 1;
	const options = modes.map((value) => ({
		value,
		label: t(value === "transfer" ? "transferMode" : value),
	}));
	const [rowWidth, setRowWidth] = useState(0);
	const [cancelWidth, setCancelWidth] = useState(0);
	// iOS draws the control as wide as its words, over Cancel if need be. That
	// width is measured beside Cancel and holds for these words at this size.
	const words = `${fontScale} ${options.map((o) => o.label).join(" ")}`;
	const [drawn, setDrawn] = useState({ words, width: 0 });
	const isTooWide =
		Platform.OS === "ios" &&
		drawn.words === words &&
		rowWidth > 0 &&
		drawn.width > 0 &&
		drawn.width > rowWidth - cancelWidth - space[2];
	const stack =
		choose &&
		(fontScale > STACK_SCALE ||
			(Platform.OS === "android" && width < STACK_WIDTH) ||
			isTooWide);
	const segmented = choose ? (
		<Segmented
			accessibilityLabel={t("mode")}
			onChange={onModeChange}
			options={options}
			stretch={stack}
			value={mode}
		/>
	) : null;
	return (
		<View style={{ gap: space[1] }}>
			<View
				onLayout={(e) => setRowWidth(widthOf(e))}
				style={{
					flexDirection: "row",
					alignItems: "center",
					justifyContent: "space-between",
					gap: space[2],
				}}
			>
				<View onLayout={(e) => setCancelWidth(widthOf(e))}>
					<TextAction label={tc("cancel")} onPress={onCancel} />
				</View>
				{editing ? (
					<Text
						accessibilityRole="header"
						numberOfLines={1}
						style={{ flex: 1, textAlign: "center" }}
						variant="section"
					>
						{t("titleEdit")}
					</Text>
				) : choose && !stack ? (
					// The M3 segmented button draws its outline past its box. iOS draws
					// it as wide as its words, at the end; Android fills what it is given.
					<View
						style={{
							flex: 1,
							alignItems: Platform.OS === "ios" ? "flex-end" : "stretch",
							paddingVertical: space[1],
						}}
					>
						<View onLayout={(e) => setDrawn({ words, width: widthOf(e) })}>
							{segmented}
						</View>
					</View>
				) : null}
				{editing ? (
					actions.length > 0 ? (
						<Menu
							accessibilityLabel={t("actions")}
							icon
							items={actions}
							label={t("actions")}
						/>
					) : (
						<View />
					)
				) : null}
			</View>
			{stack ? (
				<View style={{ paddingVertical: space[1] }}>{segmented}</View>
			) : null}
		</View>
	);
}
