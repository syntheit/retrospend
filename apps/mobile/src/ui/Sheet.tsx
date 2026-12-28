import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useState,
} from "react";
import {
	BackHandler,
	Platform,
	Pressable,
	ScrollView,
	useWindowDimensions,
	View,
} from "react-native";
import { useTranslations } from "use-intl";
import { TEST_IDS } from "@/lib/testIds";
import { useTheme } from "@/theme";
import { BarNote } from "./BarNote";
import { Button } from "./Button";
import { Glyph } from "./Glyph";
import { Menu } from "./Menu";
import { HAIRLINE } from "./metrics";
import { holdSheet } from "./openSheets";
import { SheetFrame } from "./SheetFrame";
import {
	BIG_TEXT_SCALE,
	detentsForScale,
	fillsSheet,
	type PinnedAction,
	SheetContext,
} from "./sheetContext";
import { Text } from "./Text";
import type { MenuItem } from "./types";

/**
 * The size of a full-height body (a scrolling list, the composer) in a sheet
 * with detents: the content takes the room the sheet gives it, so the body
 * flexes into what the header and the pinned footer leave.
 */
export function useSheetBodySize(): { flex: number; minHeight: number } {
	return FILL;
}

const FILL = { flex: 1, minHeight: 0 };

export type SheetDetent = "medium" | "large";

/**
 * The header's way out: an X labeled Close (a task you can walk away from), a
 * Done text button (a sheet whose choices apply as you make them), or none
 * when the sheet draws its own header (the composer).
 */
export type SheetDismiss = "close" | "done" | "none";

interface SheetProps {
	visible: boolean;
	onClose: () => void;
	/** After a closed sheet has left, where the platform says so: the next one can open then. */
	onDismissed?: () => void;
	title?: string;
	/**
	 * Heights the sheet rests at, chosen per sheet: medium for a short task
	 * (a confirm, one amount), large for a list or a long form, both for a
	 * picker. Without it the sheet fits its content.
	 */
	detents?: SheetDetent[];
	/** Default: close when the sheet has a title. */
	dismiss?: SheetDismiss;
	/**
	 * Pinned under the body, right aligned: the secondary action, then the
	 * verb (Cancel, Save). Pass ui/Button elements.
	 */
	footer?: ReactNode;
	/**
	 * How the last press of the sheet's button ended when it did not go through
	 * (no answer, failed, refused). Pinned above the footer, or at the sheet's
	 * foot when its buttons are in the body, so it is in sight wherever the body
	 * is scrolled. A form in the sheet hands its own up with its action
	 * (usePinnedAction).
	 */
	note?: string | null;
	/** Danger where `note` is an error (GUIDELINE 2.1). Default: attention. */
	noteTone?: "attention" | "danger";
	/**
	 * Puts the footer's two ends apart (Cancel at the start, the verb at the
	 * end) instead of side by side. A confirm of a destructive verb uses it, so
	 * the two are never a pair of equal buttons under one thumb.
	 */
	footerApart?: boolean;
	/**
	 * A view sheet's Edit: a pencil icon button before the dismiss item. The
	 * sheet shows facts; pressing it opens what changes them (R2, R3).
	 */
	edit?: { label: string; onPress: () => void };
	/**
	 * A view sheet's overflow menu, after the pencil: the secondary actions and
	 * Delete last (the same place a detail page's header keeps them).
	 */
	menu?: { label: string; items: MenuItem[] };
	/**
	 * A sheet of cards (the composer): the page color, so the surface cards on
	 * it read as cards, the way iOS groups a form. Default: the surface.
	 */
	grouped?: boolean;
	/**
	 * A sheet that steps through screens inside itself: the way back to the
	 * previous one, drawn as the chevron at the header's start (the way a
	 * navigation bar draws Back). Needs `backLabel` for screen readers.
	 */
	onBack?: () => void;
	backLabel?: string;
	/**
	 * The same way back where the sheet draws it in its footer: Android's Back
	 * does it too (`onBack` needs no second naming).
	 */
	systemBack?: () => void;
	/**
	 * A job that must not be cut off is running (a commit whose answer has not
	 * come): the sheet cannot be dismissed. iOS turns off the swipe down, the
	 * header's close item is not drawn, and Android's back is taken before the
	 * sheet. The caller's own `onClose` refuses while it holds as well, so a
	 * dismissal that gets past a platform never closes the sheet's state.
	 */
	locked?: boolean;
	/**
	 * Closing would lose something, so `onClose` asks first. iOS turns the swipe
	 * down off (its sheet has no event for one that was refused) and the X asks.
	 * Android cannot tell Back, a swipe and a tap beside the sheet apart: give
	 * `systemBack` the same question.
	 */
	holdsSwipe?: boolean;
	children: ReactNode;
}

/** The header's dismiss item, 28 high with a hit slop to the 44 point target. */
function DismissItem({
	kind,
	onPress,
}: {
	kind: Exclude<SheetDismiss, "none">;
	onPress: () => void;
}) {
	const t = useTranslations("mobile.common");
	const { color, size, space } = useTheme();
	const label = kind === "done" ? t("done") : t("close");
	return (
		<Pressable
			accessibilityLabel={label}
			accessibilityRole="button"
			hitSlop={space[2]}
			onPress={onPress}
			style={({ pressed }) => ({
				minWidth: size.ctlSm.phone,
				height: size.ctlSm.phone,
				paddingHorizontal: kind === "done" ? space[2] : 0,
				alignItems: "center",
				justifyContent: "center",
				borderRadius: size.ctlSm.phone / 2,
				backgroundColor:
					kind === "close" || pressed ? color.raised : "transparent",
			})}
			testID={kind === "done" ? TEST_IDS.sheet.done : TEST_IDS.sheet.close}
		>
			{kind === "done" ? (
				<Text style={{ color: color.brand }} weight="semibold">
					{label}
				</Text>
			) : (
				<Glyph color={color.fg2} name="X" size={size.icon.phone} />
			)}
		</Pressable>
	);
}

/** The header's edit item: a pencil, 28 high with a hit slop to the 44 point target. */
function EditItem({ label, onPress }: { label: string; onPress: () => void }) {
	const { color, size, space } = useTheme();
	return (
		<Pressable
			accessibilityLabel={label}
			accessibilityRole="button"
			hitSlop={space[2]}
			onPress={onPress}
			style={{
				width: size.ctlSm.phone,
				height: size.ctlSm.phone,
				alignItems: "center",
				justifyContent: "center",
				borderRadius: size.ctlSm.phone / 2,
				backgroundColor: color.raised,
			}}
			testID={TEST_IDS.sheet.edit}
		>
			<Glyph color={color.fg2} name="Pencil" size={size.icon.phone} />
		</Pressable>
	);
}

/** The header's back item: a chevron, 28 high with a hit slop to the 44 point target. */
function BackItem({ label, onPress }: { label: string; onPress: () => void }) {
	const { color, size, space } = useTheme();
	return (
		<Pressable
			accessibilityLabel={label}
			accessibilityRole="button"
			hitSlop={space[2]}
			onPress={onPress}
			style={({ pressed }) => ({
				width: size.ctlSm.phone,
				height: size.ctlSm.phone,
				alignItems: "center",
				justifyContent: "center",
				borderRadius: size.ctlSm.phone / 2,
				backgroundColor: pressed ? color.raised : "transparent",
			})}
			testID={TEST_IDS.sheet.back}
		>
			<View style={{ transform: [{ rotate: "180deg" }] }}>
				<Glyph color={color.brand} name="ChevronRight" size={size.icon.phone} />
			</View>
		</Pressable>
	);
}

/**
 * The platform sheet: a SwiftUI sheet with detents on iOS (glass at partial
 * detents comes from the system), an M3 modal bottom sheet on Android (back
 * closes it before the screen). The content is ordinary React Native views:
 * a header (the title in the section style and the dismiss item), the body,
 * and an optional pinned footer above a hairline (GUIDELINE 10).
 */
export function Sheet({
	visible,
	onClose,
	onDismissed,
	title,
	detents: wanted,
	dismiss,
	footer,
	note,
	noteTone,
	footerApart = false,
	edit,
	menu,
	grouped = false,
	onBack,
	backLabel,
	systemBack = onBack,
	locked = false,
	holdsSwipe = false,
	children,
}: SheetProps) {
	const { color, space } = useTheme();
	// Counted while up, so nothing opens a second one over it by itself.
	useEffect(() => (visible ? holdSheet() : undefined), [visible]);
	// Android's back would close the sheet: while locked it is taken here.
	useEffect(() => {
		if (!locked || !visible || Platform.OS !== "android") return;
		const hold = BackHandler.addEventListener("hardwareBackPress", () => true);
		return () => hold.remove();
	}, [locked, visible]);
	// A big text size rests every sheet with detents at large (the body
	// scrolls above the pinned footer); the default size keeps its own.
	const { fontScale } = useWindowDimensions();
	// A sheet that fits its content cannot scroll it; at a big size the content
	// can outgrow the window, so it rests at large and the body scrolls.
	const scrolls = !wanted?.length && fontScale > BIG_TEXT_SCALE;
	// What in the sheet holds it at large (useHoldLarge). A sheet that fits its
	// content has no half to leave.
	const [claims, setClaims] = useState(0);
	const holdLarge = useCallback(() => {
		setClaims((n) => n + 1);
		return () => setClaims((n) => n - 1);
	}, []);
	const way = locked ? "none" : (dismiss ?? (title ? "close" : "none"));
	// A form hands its primary action up (usePinnedAction); the sheet draws it
	// in the footer, under the scrolling body.
	const [pinned, setPinned] = useState<PinnedAction | null>(null);
	// The main action shows at the height the sheet opens at. Android lays a
	// two-height sheet out at large and shows its top half, footer not included.
	const below =
		Platform.OS === "android" &&
		Boolean(footer ?? pinned) &&
		(wanted?.includes("large") ?? false);
	const detents =
		scrolls || below || (claims > 0 && wanted?.length)
			? ["large" as const]
			: detentsForScale(wanted, fontScale);
	const fills = fillsSheet(detents);
	const tallest = !detents
		? null
		: detents.includes("large")
			? ("large" as const)
			: ("medium" as const);
	const context = useMemo(
		() => ({ detent: tallest, fills, visible, pin: setPinned, holdLarge }),
		[tallest, fills, visible, holdLarge],
	);
	const bottom =
		footer ??
		(pinned ? (
			<Button
				busy={pinned.busy}
				disabled={pinned.disabled}
				label={pinned.label}
				onPress={pinned.onPress}
				testID={TEST_IDS.sheet.primary}
			/>
		) : null);
	// Where the content takes the sheet's room (filled), it is a column that
	// tall: the header on top, the body flexing in the middle (a scrolling body
	// scrolls what does not fit), the footer pinned at the bottom.
	const content = (filled: boolean) => (
		<View
			style={{
				flex: filled ? 1 : undefined,
				minHeight: filled ? 0 : undefined,
				alignSelf: "stretch",
				gap: space[3],
				// A filled sheet ends its footer just above the safe area.
				paddingBottom:
					Platform.OS === "android" ? space[6] : filled ? space[2] : space[4],
			}}
		>
			{title || way !== "none" ? (
				<View
					style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}
				>
					{onBack && backLabel ? (
						<BackItem label={backLabel} onPress={onBack} />
					) : null}
					<Text
						// Two lines on words; a long word shrinks, never splits.
						accessibilityRole="header"
						adjustsFontSizeToFit
						minimumFontScale={0.8}
						numberOfLines={2}
						style={{ flex: 1 }}
						variant="section"
					>
						{title ?? ""}
					</Text>
					{edit ? <EditItem label={edit.label} onPress={edit.onPress} /> : null}
					{menu && menu.items.length > 0 ? (
						<Menu
							accessibilityLabel={menu.label}
							icon
							items={menu.items}
							label={menu.label}
							raised
						/>
					) : null}
					{way === "none" ? null : <DismissItem kind={way} onPress={onClose} />}
				</View>
			) : null}
			{scrolls ? (
				<ScrollView
					contentContainerStyle={{ gap: space[3] }}
					keyboardShouldPersistTaps="handled"
					style={{ flex: 1, minHeight: 0 }}
				>
					{children}
				</ScrollView>
			) : filled ? (
				<View
					style={{ flex: 1, minHeight: 0, gap: space[3], overflow: "hidden" }}
				>
					{children}
				</View>
			) : (
				children
			)}
			<BarNote text={note ?? pinned?.note} tone={note ? noteTone : undefined} />
			{bottom ? (
				<View
					style={{
						flexDirection: "row",
						// Buttons too wide for one row (long words, large text) stack.
						flexWrap: "wrap",
						justifyContent: footerApart ? "space-between" : "flex-end",
						alignItems: "center",
						gap: space[2],
						paddingTop: space[3],
						borderTopWidth: HAIRLINE,
						borderTopColor: color.line,
					}}
				>
					{bottom}
				</View>
			) : null}
		</View>
	);
	return (
		<SheetFrame
			background={grouped ? color.bg : color.surface}
			detents={detents}
			holdsSwipe={holdsSwipe}
			locked={locked}
			onBack={systemBack}
			onClose={onClose}
			onDismissed={onDismissed}
			visible={visible}
		>
			{(filled) => (
				<SheetContext.Provider value={context}>
					{content(filled)}
				</SheetContext.Provider>
			)}
		</SheetFrame>
	);
}
