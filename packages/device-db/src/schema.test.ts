import { readFileSync } from "node:fs";
import { SEALED_MODELS } from "@retrospend/api-contract/protection-inventory";
import { expect, it } from "vitest";
import {
	HELD_MODELS,
	MODEL_FILE,
	modelSchemaText,
} from "../scripts/gen-schema";

it("model-schema.json is what prisma/schema.prisma gives (run scripts/gen-schema.ts)", () => {
	expect(JSON.parse(readFileSync(MODEL_FILE, "utf8"))).toEqual(
		JSON.parse(modelSchemaText()),
	);
});

it("holds every sealed table", () => {
	const held = new Set<string>(HELD_MODELS);
	expect(SEALED_MODELS.filter((m) => !held.has(m))).toEqual([]);
});
