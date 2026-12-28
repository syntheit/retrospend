import type { RetrospendClient } from "@retrospend/api-client";
import { isDateOf } from "@retrospend/crypto/client";
import { useNetworkState } from "expo-network";
import { useCallback, useEffect, useRef, useState } from "react";
import { statusOf } from "@/auth/sign-in-secret";
import { serverOffersProtection } from "@/lib/server-info";
import { madeSetOf } from "@/protection/made-keys";
import { ASK_AGAIN_MS, useAnswersAgain } from "@/protection/useAnswersAgain";

/**
 * What the Security row shows. `hidden` is the state until the server has said
 * it offers Advanced protection (and stays when it does not, or cannot be
 * asked, which is `away`): the row fails closed. Then `loading` the keys status, and the answer:
 * `none`, `keyed` for keys this phone made, or `foreign` for others, which it
 * does not turn protection on with.
 */
export type ProtectionStatus =
	| "hidden"
	| "away"
	| "loading"
	| "error"
	| "none"
	| "foreign"
	| "keyed";

/** The two reads the row needs: the server's flag, then whether this account has keys (404 when it has none). */
export type StatusApi = {
	platform: Pick<RetrospendClient["platform"], "serverInfo">;
	protection: Pick<RetrospendClient["protection"], "keys">;
};

/** Reads the status, reporting `loading` once the flag says protection is offered. */
export async function readProtectionStatus(
	api: StatusApi,
	account: { baseUrl: string; userId: string },
	onOffered: () => void,
): Promise<ProtectionStatus> {
	try {
		if (!serverOffersProtection(await api.platform.serverInfo()))
			return "hidden";
	} catch {
		return "away";
	}
	onOffered();
	try {
		const { createdAt } = await api.protection.keys();
		return isDateOf(await madeSetOf(account), createdAt) ? "keyed" : "foreign";
	} catch (error) {
		return statusOf(error) === 404 ? "none" : "error";
	}
}

/**
 * The row's status for the signed-in account, and a way to read it again (after
 * the sheet closes, or Try again). One that could not be read is read again by
 * itself once the server can be reached.
 */
export function useProtectionStatus(
	api: StatusApi | null,
	baseUrl: string | null,
	userId: string | undefined,
) {
	const [status, setStatus] = useState<ProtectionStatus>("hidden");
	const run = useRef(0);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const reload = useCallback(async (): Promise<void> => {
		clearTimeout(timer.current);
		if (!api || !baseUrl || !userId) return setStatus("hidden");
		const mine = ++run.current;
		const settle = (next: ProtectionStatus) => {
			if (run.current !== mine) return;
			setStatus(next);
			if (next === "away")
				timer.current = setTimeout(() => void reload(), ASK_AGAIN_MS);
		};
		settle(
			await readProtectionStatus(api, { baseUrl, userId }, () =>
				settle("loading"),
			),
		);
	}, [api, baseUrl, userId]);
	useEffect(() => {
		void reload();
		return () => {
			// An answer for an account or a screen that is gone lands nowhere.
			run.current += 1;
			clearTimeout(timer.current);
		};
	}, [reload]);
	const online = useNetworkState().isInternetReachable !== false;
	const back = `${online} ${useAnswersAgain()}`;
	const seen = useRef(back);
	useEffect(() => {
		if (seen.current === back) return;
		seen.current = back;
		// What was read stays: a sheet may be open over it.
		if (online && (status === "away" || status === "error")) void reload();
	}, [back, online, status, reload]);
	return { status, reload };
}
