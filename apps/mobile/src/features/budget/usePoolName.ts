import type { RetrospendClient } from "@retrospend/api-client";
import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import type { CacheKey, ReadState } from "@/features/read/loadCached";
import { loadShared } from "@/features/read/readLedger";

type Verdict = NonNullable<
	Awaited<ReturnType<RetrospendClient["budget"]["verdict"]>>
>;
export type PoolName = Verdict["poolName"];
interface Pool {
	name: PoolName | null;
}

const POOL_CACHE: CacheKey = { name: "budget-pool", schema: 1 };

/**
 * What the budget's style calls money with no envelope yet ("To assign" in
 * Every dollar, "Not planned yet" in the others), for a place that has no
 * budget month at hand. Read only when it is `needed`: the last name known
 * first, then the server's.
 */
export function usePoolName(needed: boolean): string {
	const t = useTranslations("mobile.budget.pool");
	const { api, local } = useSession();
	const cache = local?.cache ?? null;
	const [name, setName] = useState<PoolName | null>(null);
	useEffect(() => {
		if (!needed || !api) return;
		let isOpen = true;
		const show = (read: ReadState<Pool>) => {
			if (isOpen && read.status === "ready") setName(read.data.name);
		};
		const ask = async () => ({
			name: (await api.budget.verdict({}))?.poolName ?? null,
		});
		void loadShared<Pool>(cache, POOL_CACHE, ask, show).then(show);
		return () => {
			isOpen = false;
		};
	}, [needed, api, cache]);
	return t(name ?? "NOT_PLANNED_YET");
}
