import "server-only";

import { dayKey } from "@retrospend/domain/time-zone";
import { describeError } from "~/server/error-code";
import { api } from "~/trpc/server";
import { PeopleScreen } from "./people-screen";
import { PeopleUnavailable } from "./people-states";

/**
 * The People page. The server reads people.overview and
 * hands the client Money DTOs only; mutations refresh this read.
 */
export async function PeoplePage() {
	let view: Awaited<ReturnType<typeof api.people.overview>>;
	try {
		view = await api.people.overview();
	} catch (error) {
		console.error("[people] the page could not load", describeError(error));
		return <PeopleUnavailable />;
	}
	return <PeopleScreen today={dayKey(new Date())} view={view} />;
}
