import { describe, expect, it } from "vitest";
import {
	type ProjectRoutes,
	projectRouteAt,
	projectsByMonth,
	type RouteSetting,
	withLeftProjects,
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

describe("a project the person was taken off", () => {
	const envelopeIds = new Set(["viaje", "comida"]);

	it("counts in an open month where the book kept it, and elsewhere by category", () => {
		const routeAt = projectRouteAt([to("casa", "comida")], {
			closes: [close(202609), close(202610, { bariloche: null })],
			left: {
				202609: { bariloche: "viaje" },
				202610: { bariloche: "viaje" },
				202612: { bariloche: "viaje", casa: null, old: "gone" },
			},
			envelopeIds,
		});
		expect(routeAt(202612, "bariloche")).toBe("viaje");
		expect(routeAt(202701, "bariloche")).toBeNull();
		// Kept wins over today's setting of somebody who is back on it.
		expect(routeAt(202612, "casa")).toBeNull();
		expect(routeAt(202611, "casa")).toBe("comida");
		expect(routeAt(202612, "old")).toBeNull();
		// The close has the last word, and one from before the field has none.
		expect(routeAt(202610, "bariloche")).toBeNull();
		expect(routeAt(202609, "bariloche")).toBe("viaje");
	});

	it("is kept for each of the months with a share of it, beside what was kept", () => {
		const routes: Record<number, ProjectRoutes> = {
			202611: { casa: "comida" },
			202612: { bariloche: "viaje", casa: null },
			202701: { bariloche: "viaje" },
		};
		const routesIn = (month: number) => routes[month] ?? {};
		const kept = { 202612: { casa: "comida" } };
		const months = [202611, 202612];
		expect(withLeftProjects(kept, months, routesIn, ["bariloche"])).toEqual({
			202612: { casa: "comida", bariloche: "viaje" },
		});
		// By category is kept too, and what was kept before stands.
		expect(withLeftProjects(null, months, routesIn, ["casa"])).toEqual({
			202611: { casa: "comida" },
			202612: { casa: null },
		});
		expect(
			withLeftProjects(null, months, routesIn, ["casa", "bariloche"]),
		).toEqual({
			202611: { casa: "comida" },
			202612: { casa: null, bariloche: "viaje" },
		});
		expect(withLeftProjects(kept, [202612], routesIn, ["casa"])).toBeNull();
		expect(withLeftProjects(null, months, routesIn, ["other"])).toBeNull();
	});
});
