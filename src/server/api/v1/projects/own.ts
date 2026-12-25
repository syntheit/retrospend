import { setAnalyticsExclusion } from "~/server/services/project/analytics-exclusion";
import { serve } from "../core/serve";
import { signedIn, v1 } from "../middleware";

/** What a person decides about a project for themselves alone. A protected account's phone answers it (packages/device-server). */
export const ownProjectRouter = {
	setAnalyticsExclusion: v1.projects.setAnalyticsExclusion.handler(
		serve(async ({ context, input }) => {
			const { db, principal } = signedIn(context);
			await setAnalyticsExclusion(db, principal, input.id, input.exclude);
			return { exclude: input.exclude };
		}),
	),
};
