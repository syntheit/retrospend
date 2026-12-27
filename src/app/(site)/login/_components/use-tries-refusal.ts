import { useTranslations } from "next-intl";

/**
 * The words for a sign-in the server refused for too many tries, by its code
 * (server/better-auth/sign-in-door.ts), or null for any other refusal.
 */
export function useTriesRefusal() {
	const t = useTranslations("signIn");
	return (error: { code?: string }): string | null => {
		if (error.code === "SIGN_IN_TRIES") return t("tries");
		return error.code === "SIGN_IN_TRIES_NEW_DEVICE"
			? t("triesNewDevice")
			: null;
	};
}
