/**
 * Where your shares in a project count (D31): today's setting for an open
 * month, and for a closed one what it closed with (B7), as its category links
 * do. The one owner of that rule and of what a close stores for it. Pure.
 */
import type { CloseRowCore } from "./book-source";
import type { MonthKey } from "./types";

/** Project id to envelope id; null counts by category. */
export type ProjectRoutes = Record<string, string | null>;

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
	envelopeIds: ReadonlySet<string>;
}

/**
 * The envelope a share dated in `month` counts in because of its project, or
 * null for by category. A project the month's close does not name takes today's
 * setting: the close is older than this, or had no share of it. A stored
 * envelope that is gone counts as by category, as a link to one does.
 */
export function projectRouteAt(
	routes: readonly RouteSetting[],
	closed?: ClosedProjects,
): (month: MonthKey, projectId: string | null) => string | null {
	const today = todayOf(routes);
	const stored = new Map(
		(closed?.closes ?? []).map((c) => [c.month, c.summary.projects]),
	);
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
