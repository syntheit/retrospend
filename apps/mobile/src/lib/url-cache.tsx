import { type ReactNode, useEffect, useState } from "react";
import { deviceStore } from "@/data/sqlite-store";
import { appFacts } from "@/features/feedback/runtime";
import { UrlCache } from "../../modules/app-cover/urlCache";

/** The app version this phone's cache was emptied for. */
const EMPTIED_FOR = "urlCache.emptiedFor";

/** Never fails: a phone that cannot empty it goes on, and is false. */
export async function emptyUrlCache(): Promise<boolean> {
	if (!UrlCache) return false;
	try {
		await UrlCache.empty();
		return true;
	} catch {
		return false;
	}
}

/** Once per app version. One that could not run is tried at the next start. */
export async function emptyUrlCacheAfterUpdate(): Promise<void> {
	const { appVersion, build } = appFacts();
	const version = `${appVersion} (${build})`;
	try {
		if ((await deviceStore.get(EMPTIED_FOR)) === version) return;
	} catch {
		// Not known: emptied again.
	}
	if (!(await emptyUrlCache())) return;
	await deviceStore.set(EMPTIED_FOR, version).catch(() => undefined);
}

/** Holds the app back until that is done, so it happens before the first request. */
export function AfterUrlCache({ children }: { children: ReactNode }) {
	const [ready, setReady] = useState(!UrlCache);
	useEffect(() => {
		if (!ready) void emptyUrlCacheAfterUpdate().then(() => setReady(true));
	}, [ready]);
	return ready ? children : null;
}
