import type { RetrospendClient } from "@retrospend/api-client";
import { useEffect, useState } from "react";
import { useSession } from "@/auth/session";
import type { ReadCache } from "@/data/cache";
import { deviceWrites } from "@/data/deviceWrites";

/**
 * Whether the server takes a family of writes a phone queues (a
 * `features.*Writes` flag), asked afresh each time `active` turns true. False
 * while closed, with no engine (the dev flag), nothing signed in, or no answer
 * from the server or the cache: the sheet then writes online as it always did
 * (fail closed). The cache's last answer decides at once for a phone that
 * opens offline, but never over the server's own answer.
 */
export function useServerWritesFlag(
	active: boolean,
	flag: {
		/** What the server said last, with no request. */
		cached: (cache: Pick<ReadCache, "read">) => Promise<boolean>;
		/** Asks the server, and keeps its answer for `cached`. */
		ask: (
			api: Pick<RetrospendClient, "platform">,
			cache: Pick<ReadCache, "read" | "write">,
		) => Promise<boolean>;
	},
): boolean {
	const { api, local } = useSession();
	const engine = api ? deviceWrites(api) !== null : false;
	const [on, setOn] = useState(false);
	const { cached, ask } = flag;
	useEffect(() => {
		// Each opening asks again: what an earlier opening heard is not kept.
		setOn(false);
		if (!active || !api || !local || !engine) return;
		let live = true;
		let answered = false;
		void cached(local.cache).then((value) => {
			// The cache is only for before the server answers: never over it.
			if (live && !answered) setOn(value);
		});
		void ask(api, local.cache).then((now) => {
			answered = true;
			if (live) setOn(now);
		});
		return () => {
			live = false;
		};
	}, [active, api, local, engine, cached, ask]);
	return on;
}
