import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	AccessibilityInfo,
	Animated,
	Easing,
	Platform,
	Pressable,
	View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";
import type { Failed } from "@/lib/failure";
import { TEST_IDS } from "@/lib/testIds";
import { useTheme } from "@/theme";
import { Text } from "./Text";
import { tabBarFootprint } from "./tabBarMetrics";
import { toastColors } from "./toastColors";

export interface ToastOptions {
	/** "Expense added": object plus past participle (GUIDELINE §12). */
	message: string;
	/** Money actions end with Undo (R15). */
	/**
	 * `onUndo` says how its job went, after saying so itself in a toast. A
	 * `busy` one undid nothing, so this Undo goes on that toast and on no other.
	 */
	undo?: { label: string; onUndo: () => Promise<Failed> };
}

interface ToastApi {
	show(options: ToastOptions): void;
	dismiss(): void;
}

const ToastContext = createContext<ToastApi | null>(null);
/** How far the floating Add button moves up for the toast on screen (a negative translateY). */
const ToastLiftContext = createContext<
	Animated.AnimatedInterpolation<number> | number
>(0);
const UNDO_MS = 6000;
const PLAIN_MS = 4000;

/**
 * One toast at a time, bottom of the screen above the tab bar. It announces
 * itself to screen readers, lasts longer when it carries Undo, and fades
 * (moves only when reduced motion is off). Never animates money.
 */
export function ToastProvider({
	children,
	inSheet = false,
}: {
	children: ReactNode;
	/** The body of a sheet: no tab bar is under it, so the toast sits at its end and off what is above. */
	inSheet?: boolean;
}) {
	const theme = useTheme();
	const { color, duration, radius, size, space } = theme;
	const insets = useSafeAreaInsets();
	const t = useTranslations("mobile.common");
	const [current, setCurrent] = useState<ToastOptions | null>(null);
	// The toast's height once laid out: the Add button clears it.
	const [toastHeight, setToastHeight] = useState(size.touchMin.phone);
	const progress = useRef(new Animated.Value(0)).current;
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** The toast whose Undo ran: it can still be pressed while it fades, and what it undoes is undone. */
	const undone = useRef<ToastOptions | null>(null);
	/** The toast said last, which a busy Undo's job says just before it ends. */
	const said = useRef<ToastOptions | null>(null);
	const [reduceMotion, setReduceMotion] = useState(false);
	// A screen reader needs time to read the toast and reach Undo, so with one
	// on, a toast that carries Undo stays until it is used, replaced or
	// dismissed (the escape gesture or the "Dismiss" action).
	const screenReader = useRef(false);

	useEffect(() => {
		AccessibilityInfo.isReduceMotionEnabled().then(setReduceMotion);
		AccessibilityInfo.isScreenReaderEnabled().then((on) => {
			screenReader.current = on;
		});
		const subscription = AccessibilityInfo.addEventListener(
			"screenReaderChanged",
			(on) => {
				screenReader.current = on;
			},
		);
		return () => subscription.remove();
	}, []);

	// Its end is not awaited by a screen that is gone.
	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current);
		},
		[],
	);

	const dismiss = useCallback(() => {
		if (timer.current) clearTimeout(timer.current);
		Animated.timing(progress, {
			toValue: 0,
			duration: duration.state,
			easing: Easing.bezier(0.4, 0, 1, 1),
			useNativeDriver: true,
		}).start(({ finished }) => {
			// Otherwise the next toast came in meanwhile: that one stays.
			if (finished) setCurrent(null);
		});
	}, [duration.state, progress]);

	const show = useCallback(
		(options: ToastOptions) => {
			said.current = options;
			if (timer.current) clearTimeout(timer.current);
			setCurrent(options);
			AccessibilityInfo.announceForAccessibility(options.message);
			Animated.timing(progress, {
				toValue: 1,
				duration: duration.sheet,
				easing: Easing.bezier(0.22, 1, 0.36, 1),
				useNativeDriver: true,
			}).start();
			if (options.undo && screenReader.current) return;
			timer.current = setTimeout(dismiss, options.undo ? UNDO_MS : PLAIN_MS);
		},
		[dismiss, duration.sheet, progress],
	);

	async function run(undo: NonNullable<ToastOptions["undo"]>) {
		const before = said.current;
		if ((await undo.onUndo()) !== "busy") return;
		// Onto the words its own job said, not onto what was up before it.
		const words = said.current;
		if (words && words !== before && !words.undo) show({ ...words, undo });
	}

	const api = useMemo(() => ({ show, dismiss }), [show, dismiss]);
	// The Add button rides up with the toast (the Material snackbar rule, the
	// same on iOS): the same progress drives both, so they move as one. Reduced
	// motion moves it at once.
	const clearance = toastHeight + space[2];
	const lift = useMemo(
		() =>
			reduceMotion
				? current
					? -clearance
					: 0
				: progress.interpolate({
						inputRange: [0, 1],
						outputRange: [0, -clearance],
					}),
		[reduceMotion, current, clearance, progress],
	);

	return (
		<ToastContext.Provider value={api}>
			<ToastLiftContext.Provider value={lift}>
				{children}
				{current ? (
					<Animated.View
						pointerEvents="box-none"
						style={{
							position: "absolute",
							left: space[4],
							right: space[4],
							bottom: inSheet
								? space[2]
								: insets.bottom +
									(Platform.OS === "android"
										? tabBarFootprint(theme) + space[2]
										: space[12] + space[4]),
							opacity: progress,
							transform: reduceMotion
								? []
								: [
										{
											translateY: progress.interpolate({
												inputRange: [0, 1],
												outputRange: [space[4], 0],
											}),
										},
									],
						}}
					>
						<View
							accessibilityActions={[{ name: "dismiss", label: t("dismiss") }]}
							accessibilityLiveRegion="polite"
							onAccessibilityAction={(event) => {
								if (event.nativeEvent.actionName === "dismiss") dismiss();
							}}
							onAccessibilityEscape={dismiss}
							onLayout={(event) =>
								setToastHeight(Math.round(event.nativeEvent.layout.height))
							}
							style={{
								minHeight: size.touchMin.phone,
								flexDirection: "row",
								alignItems: "center",
								gap: space[3],
								paddingLeft: space[4],
								paddingRight: space[2],
								borderRadius: radius.panel,
								backgroundColor: toastColors(color).fill,
							}}
						>
							<Text
								style={{
									flex: 1,
									color: toastColors(color).text,
									paddingVertical: space[3],
								}}
								testID={TEST_IDS.toast.message}
							>
								{current.message}
							</Text>
							{current.undo ? (
								<Pressable
									accessibilityRole="button"
									onPress={() => {
										if (undone.current === current) return;
										undone.current = current;
										if (current.undo) void run(current.undo);
										dismiss();
									}}
									style={{
										minHeight: size.touchMin.phone,
										justifyContent: "center",
										paddingHorizontal: space[3],
									}}
									testID={TEST_IDS.toast.undo}
								>
									<Text
										style={{
											color: toastColors(color).undo,
											textDecorationLine: "underline",
										}}
										weight="semibold"
									>
										{current.undo.label}
									</Text>
								</Pressable>
							) : null}
						</View>
					</Animated.View>
				) : null}
			</ToastLiftContext.Provider>
		</ToastContext.Provider>
	);
}

/**
 * The translateY that keeps a floating control clear of the toast: 0 with no
 * toast, the toast's height (and a gap) upward while one shows. Use it on an
 * `Animated.View`; without a ToastProvider it is 0.
 */
export function useToastLift():
	| Animated.AnimatedInterpolation<number>
	| number {
	return useContext(ToastLiftContext);
}

export function useToast(): ToastApi {
	const value = useContext(ToastContext);
	if (!value) throw new Error("useToast needs a ToastProvider above it");
	return value;
}
