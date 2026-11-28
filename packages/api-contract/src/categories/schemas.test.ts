import { describe, expect, it } from "vitest";
import {
	CATEGORY_CREATE_FIELDS,
	CATEGORY_EDIT_FIELDS,
	createCategorySchema,
	patchCategorySchema,
} from "./schemas";

// The device's wire, its Try again and the engine's booking all take the list
// of editable fields from the contract. It must be the PATCH body's own keys:
// everything but the id, the guard and the field PATCH refuses.

describe("the category field lists", () => {
	it("an edit may name exactly the PATCH body's fields, less the id, the guard and the kind it refuses", () => {
		const patch = Object.keys(patchCategorySchema.shape).filter(
			(k) => !["id", "expectedVersion", "kind"].includes(k),
		);
		expect([...CATEGORY_EDIT_FIELDS].sort()).toEqual(patch.sort());
		expect([...CATEGORY_EDIT_FIELDS].sort()).toEqual([
			"color",
			"excludeByDefault",
			"icon",
			"name",
		]);
		expect(CATEGORY_EDIT_FIELDS).not.toContain("kind");
	});

	it("a create may name the create body's fields beside its id, kind included", () => {
		const create = Object.keys(createCategorySchema.shape).filter(
			(k) => k !== "id",
		);
		expect([...CATEGORY_CREATE_FIELDS].sort()).toEqual(create.sort());
		expect(CATEGORY_CREATE_FIELDS).toContain("kind");
		expect(CATEGORY_CREATE_FIELDS).not.toContain("id");
	});
});
