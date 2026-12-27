import { describe, expect, it } from "vitest";
import {
	projectRouteAt,
	projectsByMonth,
	type RouteSetting,
} from "./closed-projects";

const to = (projectId: string, envelope: string | null): RouteSetting => ({
	projectId,
	budgetRouting: envelope ? "ENVELOPE" : "CATEGORY",
	budgetEnvelopeId: envelope,
});
const out = (projectId: string): RouteSetting => ({
	projectId,
	budgetRouting: "NOT_IN_BUDGET",
	budgetEnvelopeId: null,
});
const close = (month: number, projects?: Record<string, string | null>) => ({
	month,
	summary: { envelopes: [], ...(projects && { projects }) },
});

describe("projectRouteAt", () => {
	const envelopeIds = new Set(["viaje", "comida"]);
	const routeAt = projectRouteAt(
		[to("bariloche", "comida"), to("casa", null)],
		{
			closes: [
				close(202608),
				close(202609, { bariloche: "viaje", casa: "viaje" }),
				close(202610, { bariloche: null }),
				close(202611, { bariloche: "gone" }),
			],
			envelopeIds,
		},
	);

	it.each([
		["an open month: today's", 202612, "bariloche", "comida"],
		["a close with the project: what it stored", 202609, "bariloche", "viaje"],
		["also when today it goes by category", 202609, "casa", "viaje"],
		["stored by category: not today's envelope", 202610, "bariloche", null],
		["a close without the project: today's", 202611, "casa", null],
		["a close from before the field: today's", 202608, "bariloche", "comida"],
		["a stored envelope that is gone: by category", 202611, "bariloche", null],
	])("%s", (_, month, project, envelope) => {
		expect(routeAt(month, project)).toBe(envelope);
	});

	it("a cost of no project, and a project named like a property of every object", () => {
		expect(routeAt(202609, null)).toBeNull();
		expect(routeAt(202609, "constructor")).toBeNull();
	});
});

describe("projectsByMonth", () => {
	it("names each project with a share in the month, and none that is not in the budget", () => {
		const of = projectsByMonth(
			[to("bariloche", "viaje"), to("casa", null), out("work")],
			[
				{ month: 202609, projectId: "bariloche" },
				{ month: 202609, projectId: "casa" },
				{ month: 202609, projectId: "work" },
				{ month: 202610, projectId: "left" },
				{ month: 202610, projectId: "bariloche" },
			],
		);
		expect(Object.fromEntries(of)).toEqual({
			202609: { bariloche: "viaje", casa: null },
			// A project the person has left has no setting: by category.
			202610: { left: null, bariloche: "viaje" },
		});
	});
});
