import { Host } from "@expo/ui";
import { HStack, Image, Button as SwiftButton, Text } from "@expo/ui/swift-ui";
import {
	accessibilityIdentifier,
	accessibilityLabel as a11yLabel,
	background,
	buttonStyle,
	contentShape,
	disabled as disabledModifier,
	dynamicTypeSize,
	font,
	foregroundStyle,
	frame,
	padding,
	shapes,
	strokeBorder,
	tint,
} from "@expo/ui/swift-ui/modifiers";
import { useColorScheme } from "react-native";
import { useTheme } from "@/theme";
import { NativeHost } from "./NativeHost";
import { useChromeTextSize } from "./Text";
import type { ButtonIcon, ButtonProps } from "./types";

/**
 * The SwiftUI style for each variant. Every kit button (filled, outlined,
 * danger, dangerText) is a plain SwiftUI button whose label KitLabel draws
 * at the kit's size: the system's borderedProminent capsule is taller with a
 * larger label, so a row of buttons did not share one height. The glass
 * styles (glass, glassProminent) are for chrome only and lighten the tint,
 * which is what made the label unreadable (R17).
 */
export const BUTTON_STYLE = {
	filled: "plain",
	outlined: "plain",
	text: "plain",
	danger: "plain",
	dangerText: "plain",
} as const;

/**
 * The largest Dynamic Type size a text button's own label grows to: the
 * step at or under the 1.3 chrome cap (xxLarge is 1.23, xxxLarge 1.35).
 */
const CHROME_DYNAMIC_TYPE = "xxLarge";

type KitVariant = "filled" | "outlined" | "danger" | "dangerText" | "text";

/** The SF Symbol for each button glyph. */
const SYMBOL = {
	Trash2: "trash",
	Repeat: "repeat",
	Pencil: "pencil",
	Plus: "plus",
	Banknote: "banknote",
	Bell: "bell",
} as const satisfies Record<ButtonIcon, string>;

/**
 * A kit button's label (kit.css .btn), drawn by hand so the look is the
 * tokens, not the system's capsules: primary is the brand fill with the
 * brand foreground, danger the danger fill with its own foreground,
 * secondary is surface with a line-strong border and fg text, and the ghost
 * is bare danger text. Small is the 28 point control at 13/500, regular the
 * 36 point one at 14/500, so buttons in one row share one height. The
 * control height is a minimum and the label grows with the user's text size
 * up to the chrome cap (useChromeTextSize), so a larger label never clips.
 * A disabled one is faded by the system, once: a fade of our own on top of it
 * left the label unreadable. A solid one is also neutral (line fill, fg label).
 */
function KitLabel({
	label,
	variant,
	small,
	icon,
	stretch,
	touchTarget,
	disabled,
}: {
	label: string;
	variant: KitVariant;
	small: boolean;
	icon?: ButtonIcon;
	stretch?: boolean;
	touchTarget?: boolean;
	disabled?: boolean;
}) {
	const { color, radius, size, space, type } = useTheme();
	// A disabled solid button goes neutral: faded in its own colors, a light
	// label on a light fill (dark on dark in the dark theme) cannot be read.
	const off = disabled && (variant === "filled" || variant === "danger");
	const ink = off
		? color.fg
		: {
				filled: color.brandFg,
				danger: color.dangerFg,
				outlined: color.fg,
				dangerText: color.danger,
				text: color.brand,
			}[variant];
	const fill = off
		? color.line
		: variant === "filled"
			? color.brand
			: variant === "danger"
				? color.danger
				: variant === "outlined"
					? color.surface
					: null;
	const shape = shapes.roundedRectangle({ cornerRadius: radius.ctl });
	const labelSize = useChromeTextSize(small ? type.small.size : type.body.size);
	return (
		<HStack
			modifiers={[
				padding({ horizontal: space[3] }),
				frame({ minHeight: small ? size.ctlSm.phone : size.ctl.phone }),
				// A second call: expo-ui ignores maxWidth when a height is in the
				// same frame(), which kept the button at its content width (R5).
				...(stretch ? [frame({ maxWidth: Infinity })] : []),
				...(fill ? [background(fill, shape)] : []),
				...(variant === "outlined"
					? [
							strokeBorder({
								content: color.lineStrong,
								shape: "roundedRectangle",
								cornerRadius: radius.ctl,
								style: { lineWidth: 1 },
							}),
						]
					: []),
				// Outside the drawn control, so only the area that takes a touch grows.
				...(touchTarget
					? [
							frame({ minHeight: size.touchMin.phone }),
							contentShape(shapes.rectangle()),
						]
					: []),
			]}
			spacing={space[2]}
		>
			{icon ? (
				<Image color={ink} size={size.icon.phone} systemName={SYMBOL[icon]} />
			) : null}
			<Text
				modifiers={[
					font({
						size: labelSize,
						weight: "medium",
					}),
					foregroundStyle(ink),
				]}
			>
				{label}
			</Text>
		</HStack>
	);
}

/**
 * A SwiftUI button. Filled, outlined, danger and dangerText are the kit's
 * buttons (KitLabel); each label takes the token that reads on its fill,
 * since the system's own white is unreadable on the pale brand of the dark
 * theme. Text is the system's plain button in the brand color, small at the
 * system's small control size.
 */
export function Button({
	label,
	accessibilityLabel,
	testID,
	onPress,
	variant = "filled",
	size = "regular",
	icon,
	disabled,
	fill,
	touchTarget,
}: ButtonProps) {
	const { color } = useTheme();
	const scheme = useColorScheme();
	// A small text button is drawn like the small dangerText beside it (13/500,
	// the 28 point control), so two quiet controls on one row match. The
	// regular one stays the system's plain button.
	if (variant !== "text" || size === "small") {
		const button = (
			<SwiftButton
				modifiers={[
					buttonStyle(BUTTON_STYLE[variant]),
					...(fill ? [frame({ maxWidth: Infinity })] : []),
					...(accessibilityLabel ? [a11yLabel(accessibilityLabel)] : []),
					...(testID ? [accessibilityIdentifier(testID)] : []),
					...(disabled ? [disabledModifier(true)] : []),
				]}
				onPress={onPress}
			>
				<KitLabel
					disabled={disabled}
					icon={icon}
					label={label}
					small={size === "small"}
					stretch={fill}
					touchTarget={touchTarget}
					variant={variant}
				/>
			</SwiftButton>
		);
		if (fill) {
			// A host that matches the height only, so the button takes the width
			// its row gives it (two equal halves on a card).
			return (
				<Host
					colorScheme={
						scheme === "dark" || scheme === "light" ? scheme : undefined
					}
					matchContents={{ vertical: true }}
					seedColor={color.brand}
					style={{ alignSelf: "stretch" }}
				>
					{button}
				</Host>
			);
		}
		return <NativeHost>{button}</NativeHost>;
	}
	return (
		<NativeHost>
			<SwiftButton
				modifiers={[
					buttonStyle(BUTTON_STYLE.text),
					tint(color.brand),
					// The system label scales on its own; stop it where the kit's does.
					dynamicTypeSize({ max: CHROME_DYNAMIC_TYPE }),
					...(accessibilityLabel ? [a11yLabel(accessibilityLabel)] : []),
					...(testID ? [accessibilityIdentifier(testID)] : []),
					...(disabled ? [disabledModifier(true)] : []),
				]}
				onPress={onPress}
			>
				<Text modifiers={[foregroundStyle(color.brand)]}>{label}</Text>
			</SwiftButton>
		</NativeHost>
	);
}
