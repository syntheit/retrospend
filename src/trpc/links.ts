import { IDEMPOTENCY_HEADER } from "@retrospend/api-contract/common";
import { runtimeTimeZone } from "@retrospend/domain/time-zone";
import {
	type HTTPBatchLinkOptions,
	httpBatchStreamLink,
	httpLink,
	splitLink,
} from "@trpc/client";
import SuperJSON from "superjson";
import type { AppRouter } from "~/server/api/root";
import { appLoggerLink } from "./logger-link";

type RootTypes = AppRouter["_def"]["_config"]["$types"];

/** The browser's IANA time zone; the server buckets days and months in it. */
export function browserTimeZone(): string | undefined {
	return typeof window === "undefined" ? undefined : runtimeTimeZone();
}

function appHeaders(): Headers {
	const headers = new Headers();
	headers.set("x-trpc-source", "nextjs-react");
	const timeZone = browserTimeZone();
	if (timeZone) headers.set("x-timezone", timeZone);
	// Include guest session token if present (set by the /join page after registration)
	if (typeof window !== "undefined") {
		const guestToken = localStorage.getItem("guest_session_token");
		if (guestToken) {
			headers.set("x-guest-token", guestToken);
		}
		// Include viewer link ID for anonymous VIEWER access (no registration)
		const viewerLinkId = localStorage.getItem("viewer_link_id");
		if (viewerLinkId) {
			headers.set("x-viewer-link-id", viewerLinkId);
		}
	}
	return headers;
}

/** The key a call is sent under (lib/use-sent-write.ts); undefined for all others. */
const keyOf = (op: { context: Record<string, unknown> }) =>
	typeof op.context.idempotencyKey === "string"
		? op.context.idempotencyKey
		: undefined;

/**
 * How the web's tRPC calls travel: together in batches, and a save that has a
 * key in a request of its own, as a request has one key.
 */
export function appLinks(
	o: Pick<HTTPBatchLinkOptions<RootTypes>, "url" | "fetch">,
) {
	const all = { ...o, transformer: SuperJSON };
	return [
		appLoggerLink<AppRouter>(),
		splitLink<AppRouter>({
			condition: (op) => keyOf(op) !== undefined,
			true: httpLink({
				...all,
				headers: ({ op }) => {
					const headers = appHeaders();
					headers.set(IDEMPOTENCY_HEADER, keyOf(op) ?? "");
					return headers;
				},
			}),
			false: httpBatchStreamLink({ ...all, headers: appHeaders }),
		}),
	];
}
