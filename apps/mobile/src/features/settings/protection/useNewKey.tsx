import { useMemo, useState } from "react";
import { phoneNewKeyCallbacks } from "@/auth/new-key";
import { useSession } from "@/auth/session";
import { getPrimitives } from "@/crypto/native";
import { keyHolderFor } from "@/protection/key-holder";
import { NewKeySheet } from "./NewKeySheet";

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
	const open = callbacks ? () => setVisible(true) : undefined;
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
