// Which features a protected account's phone cannot use, read from the one
// route split (protection-places), so a screen never keeps its own list.
import { GROUPS, ROUTES } from "@retrospend/api-contract/protection-places";

/** A route in neither list is locked, as the router treats it. */
export function lockedRoute(route: string): boolean {
	const entry = ROUTES[route] ?? GROUPS[route.split(".")[0] as never];
	return !entry || entry.place === "locked";
}
