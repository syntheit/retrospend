import { useTranslations } from "use-intl";
import { lockedRoute } from "./locked-routes";
import { useProtected } from "./useProtected";

/** The short reason to show beside a control, or null while it works. */
export function useLockedReason(route: string): string | null {
	const t = useTranslations("protection.locked");
	const protectedNow = useProtected();
	return protectedNow && lockedRoute(route) ? t("reason") : null;
}
