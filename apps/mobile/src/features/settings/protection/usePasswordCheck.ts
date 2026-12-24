import { asKeyFlowError, enableFailureFor } from "@retrospend/crypto/client";
import { useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { keyHolderFor } from "@/protection/key-holder";

/** Opening the keys with the password checks it, and is what the run proves to the server with. */
export function usePasswordCheck() {
	const t = useTranslations("protection");
	const { api, baseUrl, state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Moves when the screen closes, so a check that ends later says nothing.
	const asked = useRef(0);
	async function check(): Promise<boolean> {
		if (busy || !api || !baseUrl || !me) return false;
		const mine = ++asked.current;
		setBusy(true);
		setError(null);
		try {
			await keyHolderFor({ baseUrl, userId: me.id }).unlock(
				password,
				api.protection,
			);
			if (asked.current !== mine) return false;
			setPassword("");
			return true;
		} catch (failure) {
			if (asked.current === mine)
				setError(t(`errors.${enableFailureFor(asKeyFlowError(failure).code)}`));
			return false;
		} finally {
			if (asked.current === mine) setBusy(false);
		}
	}
	const type = (text: string) => {
		setPassword(text);
		setError(null);
	};
	const clear = () => {
		asked.current += 1;
		type("");
		setBusy(false);
	};
	return { password, type, clear, busy, error, check };
}
