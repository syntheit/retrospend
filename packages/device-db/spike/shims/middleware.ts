// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
import { contract } from "@retrospend/api-contract";
import { problem } from "~/server/api/v1/errors";
/** `v1.<group>.<route>.handler(fn)` keeps the function beside its contract; the local router calls it. */
const over = (node: any): any =>
	new Proxy({}, {
		get(_t, key: string) {
			const next = node[key];
			if (key === "handler" && node["~orpc"]) return (handler: unknown) => ({ "~orpc": { ...node["~orpc"], handler } });
			return next ? over(next) : undefined;
		},
	});
export const v1 = over(contract);
export function signedIn(context: any) {
	if (!context.user) throw problem("unauthenticated");
	return context.user;
}
