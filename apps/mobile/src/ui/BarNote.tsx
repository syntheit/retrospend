import { useEffect } from "react";
import { AccessibilityInfo, ScrollView } from "react-native";
import { TEST_IDS } from "@/lib/testIds";
import { useTheme } from "@/theme";
import { Note } from "./Note";

/**
 * How the last press of a sheet's button ended, when it did not go through:
 * it got no answer, it failed, or it was refused. It stands directly above the
 * button bar, outside what scrolls, for as long as it is true, so whoever
 * presses the button sees it. The owners of a bar draw it (Sheet, ComposerFrame,
 * KeypadForm, and WriteFrame outside a sheet); a form only hands them the text
 * and draws none itself (saveNotes.test.ts).
 *
 * At a large text size it takes at most a third of the sheet and scrolls. It is
 * read out when it appears: queued, so the button's own change of words does
 * not cut it off.
 */
export function BarNote({
	text,
	tone = "attention",
	gutter = false,
}: {
	text: string | null | undefined;
	/** Danger for an error (a wrong password); attention for what needs the person. */
	tone?: "attention" | "danger";
	/** The bar's owner has no side padding of its own. */
	gutter?: boolean;
}) {
	const { space } = useTheme();
	useEffect(() => {
		if (!text) return;
		AccessibilityInfo.announceForAccessibilityWithOptions(text, {
			queue: true,
		});
	}, [text]);
	if (!text) return null;
	return (
		<ScrollView
			contentContainerStyle={
				gutter
					? { paddingHorizontal: space[4], paddingVertical: space[2] }
					: undefined
			}
			keyboardShouldPersistTaps="handled"
			style={{ flexGrow: 0, flexShrink: 0, maxHeight: "33%" }}
			testID={TEST_IDS.sheet.note}
		>
			<Note tone={tone}>{text}</Note>
		</ScrollView>
	);
}
