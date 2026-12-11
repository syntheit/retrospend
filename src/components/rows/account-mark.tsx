"use client";

import Image from "next/image";
import {
	type AccountIcon,
	brandBySlug,
	brandUsesOwnColor,
	isAccountGlyph,
	isMonogramSlot,
	MONOGRAM_BG,
	monogramLetter,
} from "~/lib/account-icons";
import { GLYPH_ICONS } from "~/lib/account-icons/glyphs";
import { cn } from "~/lib/cn";

/**
 * The mark beside an account: a bundled logo drawn in its own color (asset
 * data, not a UI token; a logo that would vanish in a theme is drawn as a
 * solid silhouette (the logo's shape filled with the text color) there, so it stays visible in both), the first letter of the name on a
 * palette color, a glyph in the text color, a country flag, or the person's
 * own picture.
 *
 * "row" is the 32px tile of a list row (the one lead the row has). "menu" is
 * the bare 16px mark in a picker or menu, in the lead slot where a flag sat.
 * Decorative: the name is always written next to it.
 */
export function AccountMark({
	icon,
	name,
	size = "row",
}: {
	icon: AccountIcon;
	name: string;
	size?: "row" | "menu";
}) {
	const row = size === "row";
	const box = row ? "size-8 rounded-ctl" : "size-4 rounded-chip";
	const inner = row ? "size-5" : "size-4";
	const base = "inline-flex shrink-0 items-center justify-center";

	if (icon.kind === "BRAND") {
		const brand = brandBySlug(icon.value);
		if (!brand) return null;
		if (brand.type === "color") {
			const silhouette = brand.darkInk || brand.lightInk;
			// The silhouette shows only in the theme where the ink would vanish.
			const maskUrl = `url(${brand.file})`;
			return (
				<span
					aria-hidden="true"
					className={cn(base, "text-fg-2", row && "bg-raised", box)}
				>
					<Image
						alt=""
						className={cn(
							inner,
							"object-contain",
							brand.darkInk && "dark:hidden",
							brand.lightInk && "hidden dark:block",
						)}
						height={row ? 20 : 16}
						src={brand.file}
						unoptimized
						width={row ? 20 : 16}
					/>
					{silhouette ? (
						<span
							className={cn(
								inner,
								"bg-current",
								brand.darkInk && "hidden dark:block",
								brand.lightInk && "dark:hidden",
							)}
							style={{
								maskImage: maskUrl,
								maskPosition: "center",
								maskRepeat: "no-repeat",
								maskSize: "contain",
								WebkitMaskImage: maskUrl,
								WebkitMaskPosition: "center",
								WebkitMaskRepeat: "no-repeat",
								WebkitMaskSize: "contain",
							}}
						/>
					) : null}
				</span>
			);
		}
		const own = brandUsesOwnColor(brand.hex);
		return (
			<span
				aria-hidden="true"
				className={cn(base, "text-fg-2", row && "bg-raised", box)}
			>
				<svg
					aria-hidden="true"
					className={cn(inner, !own && "fill-current")}
					focusable="false"
					style={own ? { fill: `#${brand.hex}` } : undefined}
					viewBox="0 0 24 24"
				>
					<path d={brand.path} />
				</svg>
			</span>
		);
	}

	if (icon.kind === "GLYPH") {
		if (!isAccountGlyph(icon.value)) return null;
		const Glyph = GLYPH_ICONS[icon.value];
		return (
			<span
				aria-hidden="true"
				className={cn(base, "text-fg-2", row && "bg-raised", box)}
			>
				<Glyph className="size-4" strokeWidth={1.75} />
			</span>
		);
	}

	if (icon.kind === "FLAG") {
		return (
			<span aria-hidden="true" className={cn(base, row && "bg-raised", box)}>
				<FlagMark code={icon.value} size={size} />
			</span>
		);
	}

	if (icon.kind === "MONOGRAM") {
		const slot = isMonogramSlot(icon.value) ? icon.value : "avatar-1";
		return (
			<span
				aria-hidden="true"
				className={cn(
					base,
					"text-avatar-fg font-medium",
					row ? "text-small" : "text-meta",
					MONOGRAM_BG[slot],
					box,
				)}
			>
				{monogramLetter(name)}
			</span>
		);
	}

	return (
		<span
			aria-hidden="true"
			className={cn(base, "overflow-hidden", row && "bg-raised", box)}
		>
			<Image
				alt=""
				className="size-full object-contain"
				height={row ? 32 : 16}
				src={icon.value}
				unoptimized
				width={row ? 32 : 16}
			/>
		</span>
	);
}

/**
 * A country flag, round, from the bundled flag files. Inside the row's tile it
 * is 20px (the size of a logo there); bare in a picker it is 16px.
 */
export function FlagMark({
	code,
	size = "row",
}: {
	code: string;
	size?: "row" | "menu";
}) {
	const px = size === "row" ? 20 : 16;
	return (
		<Image
			alt=""
			aria-hidden="true"
			className={cn(
				"shrink-0 rounded-full object-cover",
				size === "row" ? "size-5" : "size-4",
			)}
			height={px}
			src={`/images/flags/${code}.svg`}
			unoptimized
			width={px}
		/>
	);
}
