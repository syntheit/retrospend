import {
	createContext,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
} from "react";
import { Platform, useWindowDimensions } from "react-native";
import { type Theme, useTheme } from "@/theme";
import { HAIRLINE } from "./metrics";

/** The sheet's handle and header row above a body, plus its padding. */
export const SHEET_CHROME = Platform.OS === "ios" ? 84 : 120;

/** The centered form sheet of an Android tablet: 640 wide (the web composer's width). */
export const DIALOG_WIDTH = 640;

/** Its height: most of the window, never taller than a form needs. */
export function dialogHeight(window: number): number {
	return Math.min(Math.round(window * 0.9), 800);
}

/** The pinned footer's height: a hairline, its padding and one button row. */
export function footerHeight({ size, space }: Theme): number {
	return HAIRLINE + space[3] + size.touchMin.phone;
}

/** How much of the window an Android sheet at full height gives its body. */
const LARGE_FILL = 0.8;
/** A medium detent rests at half the window. */
const MEDIUM_SHARE = 0.5;

/**
 * The text scale above which a sheet always rests at its large detent: the
 * body is taller than a medium sheet has room for, so the person would scroll
 * a half-height window. Matches the cap the chrome text keeps (1.3).
 */
export const BIG_TEXT_SCALE = 1.3;

/**
 * The detents a sheet rests at for the person's text size. At the default
 * size they are the sheet's own; at a big size a sheet with detents has only
 * large, so the body gets the whole window and scrolls above the pinned
 * footer. A sheet that fits its content (no detents) is left as it is.
 */
export function detentsForScale<T extends "medium" | "large">(
	detents: T[] | undefined,
	fontScale: number,
): (T | "large")[] | undefined {
	if (!detents || detents.length === 0 || fontScale <= BIG_TEXT_SCALE) {
		return detents;
	}
	return ["large"];
}

/**
 * Whether the content takes the room the sheet gives it: a sheet with detents.
 * It is a column that tall, the header on top, the body flexing in the middle
 * and the footer pinned at the bottom, and it shrinks when the system makes
 * room for the keyboard. A sheet that fits its content (no detents) lets the
 * content size itself.
 */
export function fillsSheet(detents: readonly unknown[] | undefined): boolean {
	return detents !== undefined && detents.length > 0;
}

/** The one primary action a form hands to the sheet's pinned footer. */
export interface PinnedAction {
	label: string;
	disabled: boolean;
	/** A request is in flight (Android shows the loading indicator in the button). */
	busy?: boolean;
	/** How the last press ended when it did not go through; drawn above the footer (BarNote). */
	note?: string | null;
	onPress: () => void;
}

export interface SheetContextValue {
	/** The tallest height the sheet rests at; null when it fits its content. */
	detent: "medium" | "large" | null;
	/** The content takes the sheet's own room (see fillsSheet). */
	fills?: boolean;
	/** False while the sheet is closed; its content stays mounted. */
	visible?: boolean;
	pin: (action: PinnedAction | null) => void;
	/** Holds the sheet at large until the returned release (see useHoldLarge). */
	holdLarge?: () => () => void;
}

/** Set by Sheet. Outside a sheet (a test, the gallery) a form draws its own button. */
export const SheetContext = createContext<SheetContextValue | null>(null);

/**
 * Hands the sheet this form's primary action, which it draws in the pinned
 * footer under the scrolling body. Returns true once the sheet has it, so the
 * form leaves its own button out; false outside a sheet.
 */
export function usePinnedAction(action: PinnedAction): boolean {
	const sheet = useContext(SheetContext);
	const pin = sheet?.pin ?? null;
	const press = useRef(action.onPress);
	press.current = action.onPress;
	const { label, disabled, busy, note } = action;
	useEffect(() => {
		if (!pin) return;
		pin({ label, disabled, busy, note, onPress: () => press.current() });
		return () => pin(null);
	}, [pin, label, disabled, busy, note]);
	return pin !== null;
}

/**
 * Holds the sheet around the caller at large while it is mounted: half the
 * window does not hold a keypad with its amount, nor on Android a text field
 * above the system keyboard. What needs the room claims it itself, so no sheet
 * names it and a new one cannot forget.
 */
export function useHoldLarge(needed = true): void {
	const hold = useContext(SheetContext)?.holdLarge;
	useLayoutEffect(() => (needed ? hold?.() : undefined), [hold, needed]);
}

/** What takes typed text holds the sheet at large on Android (useHoldLarge). */
export function useHoldForTyping(typing = true): void {
	useHoldLarge(typing && Platform.OS === "android");
}

/** How a scrolling sheet body sizes itself. */
export interface SheetFill {
	flex?: number;
	minHeight?: number;
	maxHeight?: number;
}

/**
 * How a scrolling sheet body sizes itself so the header, the whole body and
 * the pinned footer all show. Where the content takes the sheet's room, the
 * body flexes into what is left and scrolls what does not fit: a fixed height
 * there is a guess, and a wrong one loses the header, the footer or what is
 * under the keyboard. Outside such a sheet it is bounded by the window.
 */
export function useSheetFill(): SheetFill {
	const sheet = useContext(SheetContext);
	const theme = useTheme();
	const { height } = useWindowDimensions();
	if (sheet?.fills) return { flex: 1, minHeight: 0 };
	const footer = footerHeight(theme) + theme.space[3];
	const room = Math.max(
		0,
		sheet?.detent === "medium"
			? height * MEDIUM_SHARE - SHEET_CHROME - footer
			: height * LARGE_FILL - footer,
	);
	return { minHeight: room, maxHeight: room };
}

/** How long a dismissed sheet takes to leave before the next one can show. */
export const SHEET_LEAVES_MS = 450;
