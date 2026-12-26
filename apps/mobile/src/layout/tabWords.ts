import { useTranslations } from "use-intl";
import { IPAD_SIDEBAR } from "./destinations";

/** The words of the five tabs in the iOS tab bar, in its order. */
export function useTabWords() {
	const t = useTranslations("mobile.tabs");
	const tw = useTranslations("mobile.wealth");
	return {
		home: t("home"),
		activity: t("activity"),
		budget: t("budget"),
		wealth: tw("title"),
		// iPad lists Projects on its own, so this tab is People there.
		people: IPAD_SIDEBAR ? t("peopleSegment") : t("people"),
	};
}
