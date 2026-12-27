import type { RetrospendClient } from "@retrospend/api-client";
import { useEffect, useState } from "react";
import { serverSendsNoEmail } from "@/lib/server-info";

/**
 * True once the server has said it sends no email. Until then, and when it
 * cannot be asked or does not say, false: nothing is claimed on a guess.
 */
export function useSendsNoEmail(
	platform: Pick<RetrospendClient["platform"], "serverInfo"> | null | undefined,
): boolean {
	const [noEmail, setNoEmail] = useState(false);
	useEffect(() => {
		let gone = false;
		const ask = async () => {
			try {
				const info = await platform?.serverInfo();
				if (!gone) setNoEmail(!!info && serverSendsNoEmail(info));
			} catch {
				// No answer: keep what was said before.
			}
		};
		void ask();
		return () => {
			gone = true;
		};
	}, [platform]);
	return noEmail;
}
