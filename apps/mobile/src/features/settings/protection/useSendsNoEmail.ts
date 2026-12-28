import type { RetrospendClient } from "@retrospend/api-client";
import { useEffect, useState } from "react";
import { serverSendsNoEmail } from "@/lib/server-info";
import { useAnswersAgain } from "@/protection/useAnswersAgain";

/**
 * True once the server has said it sends no email. Until then, and when it
 * cannot be asked or does not say, false: nothing is claimed on a guess.
 */
export function useSendsNoEmail(
	// The client, not a group of it: a group is a new object at every access.
	api: Pick<RetrospendClient, "platform"> | null | undefined,
): boolean {
	const [noEmail, setNoEmail] = useState(false);
	const again = useAnswersAgain();
	// biome-ignore lint/correctness/useExhaustiveDependencies: a server that answers again is asked again
	useEffect(() => {
		let gone = false;
		const ask = async () => {
			try {
				const info = await api?.platform.serverInfo();
				if (!gone) setNoEmail(!!info && serverSendsNoEmail(info));
			} catch {
				// No answer: keep what was said before.
			}
		};
		void ask();
		return () => {
			gone = true;
		};
	}, [api, again]);
	return noEmail;
}
