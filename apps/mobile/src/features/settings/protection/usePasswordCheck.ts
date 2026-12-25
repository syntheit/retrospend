import { asKeyFlowError, enableFailureFor } from "@retrospend/crypto/client";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { keyHolderFor } from "@/protection/key-holder";

const blank = (step: object | null) => ({
	step,
	password: "",
	busy: false,
	error: null as string | null,
});

/**
 * Opening the keys with the password checks it, and is what the run proves to
 * the server with. What is typed belongs to the one confirm step (`step`) it
 * was typed into: however that step ends, the next one starts empty.
 */
export function usePasswordCheck(step: object | null) {
	const t = useTranslations("protection");
	const { api, baseUrl, state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const [held, setHeld] = useState(() => blank(step));
	// Dropped in the render that sees another step, not kept unseen.
	if (held.step !== step) setHeld(blank(step));
	const { password, busy, error } = held.step === step ? held : blank(step);
	/** A check that ends after its step says nothing on the next one. */
	const update = (patch: Partial<ReturnType<typeof blank>>) =>
		setHeld((now) => (now.step === step ? { ...now, ...patch } : now));
	async function check(): Promise<boolean> {
		if (busy || !api || !baseUrl || !me) return false;
		update({ busy: true, error: null });
		try {
			await keyHolderFor({ baseUrl, userId: me.id }).unlock(
				password,
				api.protection,
			);
			update({ password: "", busy: false });
			return true;
		} catch (failure) {
			update({
				busy: false,
				error: t(`errors.${enableFailureFor(asKeyFlowError(failure).code)}`),
			});
			return false;
		}
	}
	const type = (text: string) => update({ password: text, error: null });
	return { password, type, busy, error, check };
}
