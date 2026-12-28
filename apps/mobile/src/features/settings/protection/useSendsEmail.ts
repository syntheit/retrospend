import type { RetrospendClient } from "@retrospend/api-client";
import { useEffect, useState } from "react";
import { type SendsEmail, serverSendsEmail } from "@/lib/server-info";
import { useAnswersAgain } from "@/protection/useAnswersAgain";

/**
 * Whether the server sends email, which getting back in with the recovery key
 * needs: `unknown` until it has said so in this run, and for one that does not
 * say. A screen promises the key's way back only on `yes`.
 */
export function useSendsEmail(
	// The client, not a group of it: a group is a new object at every access.
	api: Pick<RetrospendClient, "platform"> | null | undefined,
): SendsEmail {
	const [sends, setSends] = useState<SendsEmail>("unknown");
	const again = useAnswersAgain();
	// biome-ignore lint/correctness/useExhaustiveDependencies: a server that answers again is asked again
	useEffect(() => {
		let gone = false;
		const ask = async () => {
			try {
				const info = await api?.platform.serverInfo();
				if (!gone && info) setSends(serverSendsEmail(info));
			} catch {
				// No answer: keep what was said before.
			}
		};
		void ask();
		return () => {
			gone = true;
		};
	}, [api, again]);
	return sends;
}
