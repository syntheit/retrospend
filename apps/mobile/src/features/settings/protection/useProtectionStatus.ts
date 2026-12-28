import type { RetrospendClient } from "@retrospend/api-client";
import { isDateOf } from "@retrospend/crypto/client";
import { useNetworkState } from "expo-network";
import { useCallback, useEffect, useRef, useState } from "react";
import { statusOf } from "@/auth/sign-in-secret";
import { serverOffersProtection } from "@/lib/server-info";
import { isSetupOpen, madeSetOf } from "@/protection/made-keys";
import { ASK_AGAIN_MS, useAnswersAgain } from "@/protection/useAnswersAgain";

/**
 * What the Security row shows. `hidden` is the state until the server has said
 * it offers Advanced protection (and stays when it does not, or cannot be
 * asked, which is `away`): the row fails closed. Then `loading` the keys status, and the answer:
 * `none`, `keyed` for keys this phone made (`unfinished` while protection was
 * never on with them), or `foreign` for others, which it does not turn
 * protection on with.
 */
export type ProtectionStatus =
	| "hidden"
	| "away"
	| "loading"
	| "error"
	| "none"
	| "foreign"
	| "unfinished"
	| "keyed";

/** The two reads the row needs: the server's flag, then whether this account has keys (404 when it has none). */
export type StatusApi = {
	platform: Pick<RetrospendClient["platform"], "serverInfo">;
	protection: Pick<RetrospendClient["protection"], "keys">;
};

/** `keyMadeAt`: when the recovery key that counts now was made, from a server that says so. */
type Read = { status: ProtectionStatus; keyMadeAt?: string };

/** Reads the status, reporting `loading` once the flag says protection is offered. */
export async function readProtectionStatus(
	api: StatusApi,
	account: { baseUrl: string; userId: string },
	onOffered: () => void,
): Promise<Read> {
	try {
		if (!serverOffersProtection(await api.platform.serverInfo()))
			return { status: "hidden" };
	} catch {
		return { status: "away" };
	}
	onOffered();
	try {
		const keys = await api.protection.keys();
		const keyMadeAt = keys.recoveryKeyCreatedAt;
		const made = await madeSetOf(account);
		if (!made || !isDateOf(made, keys.createdAt))
			return { status: "foreign", keyMadeAt };
		const isOpen = await isSetupOpen(account, made).catch(() => false);
		return { status: isOpen ? "unfinished" : "keyed", keyMadeAt };
	} catch (error) {
		return { status: statusOf(error) === 404 ? "none" : "error" };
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
	const [{ status, keyMadeAt }, setRead] = useState<Read>({ status: "hidden" });
	const [isRead, setIsRead] = useState(false);
	const run = useRef(0);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const reload = useCallback(async (): Promise<void> => {
		clearTimeout(timer.current);
		if (!api || !baseUrl || !userId) return setRead({ status: "hidden" });
		const mine = ++run.current;
		const settle = (next: Read) => {
			if (run.current !== mine) return;
			setRead(next);
			setIsRead(true);
			if (next.status === "away")
				timer.current = setTimeout(() => void reload(), ASK_AGAIN_MS);
		};
		settle(
			await readProtectionStatus(api, { baseUrl, userId }, () =>
				settle({ status: "loading" }),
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
	return { status, keyMadeAt, isRead, reload };
}
/** `isRead`: the server was asked, whatever came of it. */
export type ProtectionRead = ReturnType<typeof useProtectionStatus>;
