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
 * solid silhouette (the logo's shape filled with the text color) there, so it stays visible in both;
 * a logo with a dark file shows that file in the dark theme), the first letter of the name on a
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
			// What each theme shows: a file, plain or as a silhouette. When both
			// themes show the same, one piece is drawn; else each piece is hidden in
			// the other theme.
			const light = { file: brand.file, silhouette: brand.lightInk };
			const dark = {
				file: brand.darkFile ?? brand.file,
				silhouette: brand.darkInk,
			};
			const same =
				light.file === dark.file && light.silhouette === dark.silhouette;
			const piece = (
				view: { file: string; silhouette: boolean },
				only: "light" | "dark" | null,
			) => {
				const shown =
					only === "light"
						? "dark:hidden"
						: only === "dark"
							? "hidden dark:block"
							: "";
				if (!view.silhouette)
					return (
						<Image
							alt=""
							className={cn(inner, "object-contain", shown)}
							height={row ? 20 : 16}
							src={view.file}
							unoptimized
							width={row ? 20 : 16}
						/>
					);
				const mask = `url(${view.file})`;
				return (
					<span
						className={cn(inner, "bg-current", shown)}
						style={{
							maskImage: mask,
							maskPosition: "center",
							maskRepeat: "no-repeat",
							maskSize: "contain",
							WebkitMaskImage: mask,
							WebkitMaskPosition: "center",
							WebkitMaskRepeat: "no-repeat",
							WebkitMaskSize: "contain",
						}}
					/>
				);
			};
			return (
				<span
					aria-hidden="true"
					className={cn(base, "text-fg-2", row && "bg-raised", box)}
				>
					{piece(light, same ? null : "light")}
					{same ? null : piece(dark, "dark")}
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
