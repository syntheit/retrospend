import type { RetrospendClient } from "@retrospend/api-client";
import { useNetworkState } from "expo-network";
import { useEffect, useMemo, useState } from "react";
import { phoneNewKeyCallbacks } from "@/auth/new-key";
import { useSession } from "@/auth/session";
import { getPrimitives } from "@/crypto/native";
import { serverOffersProtection } from "@/lib/server-info";
import { keyHolderFor } from "@/protection/key-holder";
import { useAnswersAgain } from "@/protection/useAnswersAgain";
import { NewKeySheet } from "./NewKeySheet";

/** Whether the server has said that it takes a new key; false until then. */
function useTakesNewKey(api: RetrospendClient | null | undefined): boolean {
	const [takes, setTakes] = useState(false);
	const online = useNetworkState().isInternetReachable !== false;
	const again = useAnswersAgain();
	// biome-ignore lint/correctness/useExhaustiveDependencies: what an earlier server said does not count
	useEffect(() => setTakes(false), [api]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a server that answers again is asked again
	useEffect(() => {
		// Asked again once the connection is back; what it said stays until then.
		if (!online) return;
		let gone = false;
		const ask = async () => {
			const info = await api?.platform.serverInfo();
			if (!gone && info) setTakes(serverOffersProtection(info));
		};
		ask().catch(() => undefined);
		return () => {
			gone = true;
		};
	}, [api, online, again]);
	return takes;
}

/** Make new key: whether it can be offered, how to open it, and its sheet. */
export function useNewKey(onClosed?: () => void) {
	const { api, baseUrl, state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const [visible, setVisible] = useState(false);
	const meId = me?.id;
	// One set of callbacks for the sheet's life, like the enable sheet's.
	const callbacks = useMemo(
		() =>
			api && baseUrl && meId
				? phoneNewKeyCallbacks(
						{
							api: api.protection,
							userId: meId,
							adopt: keyHolderFor({ baseUrl, userId: meId }).adopt,
						},
						{ primitives: getPrimitives },
					)
				: null,
		[api, baseUrl, meId],
	);
	const takesNewKey = useTakesNewKey(me ? api : null);
	const open = callbacks && takesNewKey ? () => setVisible(true) : undefined;
	const sheet =
		me && callbacks ? (
			<NewKeySheet
				account={me.email}
				makeKey={callbacks.makeKey}
				onClose={() => {
					setVisible(false);
					onClosed?.();
				}}
				save={callbacks.save}
				visible={visible}
			/>
		) : null;
	return { open, sheet };
}
