/**
 * Where your shares in a project count (D31): today's setting for an open
 * month, and for a closed one what it closed with (B7), as its category links
 * do. The one owner of that rule and of what a close stores for it. Pure.
 */
import type { CloseRowCore } from "./book-source";
import type { MonthKey } from "./types";

/** Project id to envelope id; null counts by category. */
export type ProjectRoutes = Record<string, string | null>;

/**
 * Where projects the person was taken off counted in finished months that had
 * not closed by then, by month (YYYYMM). Those months close with it.
 */
export type LeftProjects = Record<string, ProjectRoutes>;

export interface RouteSetting {
	projectId: string;
	budgetRouting: "CATEGORY" | "ENVELOPE" | "NOT_IN_BUDGET";
	budgetEnvelopeId: string | null;
}

/** The envelope each project counts in today; one that is not here counts by category. */
const todayOf = (routes: readonly RouteSetting[]) =>
	new Map(
		routes
			.filter((r) => r.budgetRouting === "ENVELOPE" && r.budgetEnvelopeId)
			.map((r) => [r.projectId, r.budgetEnvelopeId as string]),
	);

/** What a book's closes say about projects, and the envelopes that are still there. */
export interface ClosedProjects {
	closes: readonly Pick<CloseRowCore, "month" | "summary">[];
	left?: LeftProjects | null;
	envelopeIds: ReadonlySet<string>;
}

/**
 * The envelope a share dated in `month` counts in because of its project, or
 * null for by category. A project the month's close does not name takes today's
 * setting: the close is older than this, or had no share of it. So does one in
 * an open month, unless the book kept it for that month (LeftProjects). A stored
 * envelope that is gone counts as by category, as a link to one does.
 */
export function projectRouteAt(
	routes: readonly RouteSetting[],
	closed?: ClosedProjects,
): (month: MonthKey, projectId: string | null) => string | null {
	const today = todayOf(routes);
	const stored = new Map<MonthKey, ProjectRoutes>();
	for (const [month, projects] of Object.entries(closed?.left ?? {}))
		stored.set(Number(month), projects);
	for (const { month, summary } of closed?.closes ?? [])
		stored.set(month, { ...stored.get(month), ...summary.projects });
	return (month, projectId) => {
		if (!projectId) return null;
		const kept = stored.get(month);
		if (!kept || !Object.hasOwn(kept, projectId))
			return today.get(projectId) ?? null;
		const envelope = kept[projectId] ?? null;
		return envelope && closed?.envelopeIds.has(envelope) ? envelope : null;
	};
}

/**
 * What each month's close stores: where every project with a share in it counts
 * today. A project counted "Not in budget" has no share in any figure and is
 * left out, so it takes the setting of the day it counts again.
 */
export function projectsByMonth(
	routes: readonly RouteSetting[],
	shares: readonly { month: MonthKey; projectId: string }[],
): Map<MonthKey, ProjectRoutes> {
	const today = todayOf(routes);
	const out = new Set(
		routes
			.filter((r) => r.budgetRouting === "NOT_IN_BUDGET")
			.map((r) => r.projectId),
	);
	const byMonth = new Map<MonthKey, ProjectRoutes>();
	for (const { month, projectId } of shares) {
		if (out.has(projectId)) continue;
		const projects = byMonth.get(month) ?? {};
		projects[projectId] = today.get(projectId) ?? null;
		byMonth.set(month, projects);
	}
	return byMonth;
}

/**
 * What a book keeps of projects the person is taken off: where each counts in
 * every one of `months` (finished, not closed) that has a share of it. What was
 * kept before stands. Null when there is nothing to add.
 */
export function withLeftProjects(
	left: LeftProjects | null,
	months: readonly MonthKey[],
	routesIn: (month: MonthKey) => ProjectRoutes,
	projectIds: readonly string[],
): LeftProjects | null {
	const added = months.flatMap((month) => {
		const routes = routesIn(month);
		const kept = left?.[month] ?? {};
		const fresh = projectIds
			.filter((id) => Object.hasOwn(routes, id) && !Object.hasOwn(kept, id))
			.map((id) => [id, routes[id] ?? null] as const);
		return fresh.length > 0
			? [[month, { ...kept, ...Object.fromEntries(fresh) }] as const]
			: [];
	});
	return added.length > 0 ? { ...left, ...Object.fromEntries(added) } : null;
}
