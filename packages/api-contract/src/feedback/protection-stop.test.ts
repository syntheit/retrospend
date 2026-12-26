import { describe, expect, it } from "vitest";
import { listContractRoutes } from "../common";
import { contract } from "../index";
import { isCodeName, protectionStopSchema, STOP_NAMES_MAX } from "./index";

const routes = listContractRoutes(contract).map((r) => r.key.join("."));
const stop = (names: string[], code = "figures_differ") => ({
	flow: "on",
	code,
	names,
	occurredAt: "2026-12-26T10:00:00.000Z",
});

describe("why turning protection on or off stopped", () => {
	it("may name every route there is, all of them at once", () => {
		expect(routes.filter((name) => !isCodeName(name))).toEqual([]);
		expect(routes.length).toBeGreaterThan(STOP_NAMES_MAX / 2);
		const reads = routes.slice(0, STOP_NAMES_MAX);
		expect(protectionStopSchema.safeParse(stop(reads)).success).toBe(true);
	});

	it.each([
		"Cena de Lucia",
		"1500.00",
		"clx9f2k3j0000abc123",
		"2026-12-26",
		"a@b.example",
		'{"q":"Lu"}',
		"/people/lucia",
		"",
		"x".repeat(65),
	])("takes no %j", (text) => {
		expect(protectionStopSchema.safeParse(stop([text])).success).toBe(false);
		expect(protectionStopSchema.safeParse(stop([], text)).success).toBe(false);
	});
});
