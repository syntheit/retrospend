import type { RetrospendClient } from "@retrospend/api-client";
import { isBlankCategoryName } from "@retrospend/domain/category-name";
import type { CacheKey } from "@/features/read/loadCached";
import type { SeenCategory } from "./deviceCategories";

type Client = RetrospendClient["categories"];

export type Category = Awaited<ReturnType<Client["list"]>>["items"][number];
export type CategoryColor = Category["color"];

export const CATEGORIES_CACHE: CacheKey = {
	name: "settings.categories",
	schema: 1,
};

export function fetchCategories(api: RetrospendClient) {
	return async (): Promise<Category[]> =>
		(await api.categories.list({ limit: 200 })).items;
}

export interface CategoryDraft {
	name: string;
	color: CategoryColor;
	/** A key from CATEGORY_ICON_NAMES; null: the glyph the name suggests. */
	icon: string | null;
	excludeByDefault: boolean;
}

export function draftOf(category: Category | null): CategoryDraft {
	return {
		name: category?.name ?? "",
		color: category?.color ?? "teal",
		icon: category?.icon ?? null,
		excludeByDefault: category?.excludeByDefault ?? false,
	};
}

/** A name is stored as typed: only one that is blank once trimmed, or longer than 64, is refused. */
export function draftValid(draft: CategoryDraft): boolean {
	return !isBlankCategoryName(draft.name) && draft.name.length <= 64;
}

/**
 * What the list showed of the category: the version a write is checked against
 * and the name it was shown under. Null when the list has no version (a copy
 * kept before the server sent one): a write is never based on a guess.
 */
export function seenOf(category: Category): SeenCategory | null {
	return Number.isInteger(category.version)
		? { version: category.version, name: category.name }
		: null;
}

/** What changed, as the PATCH wants it (the name as typed); empty when nothing did. */
export function changesOf(
	draft: CategoryDraft,
	category: Category,
): Partial<CategoryDraft> {
	const next: Partial<CategoryDraft> = {};
	if (draft.name !== category.name) next.name = draft.name;
	if (draft.color !== category.color) next.color = draft.color;
	if (draft.icon !== category.icon) next.icon = draft.icon;
	if (draft.excludeByDefault !== category.excludeByDefault) {
		next.excludeByDefault = draft.excludeByDefault;
	}
	return next;
}
