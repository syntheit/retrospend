import { router } from "expo-router";
import { useEffect } from "react";
import { useTranslations } from "use-intl";
import { useLifecycle } from "@/protection/lifecycle-context";
import { showAlert } from "@/ui/alert";
import { protectionRun } from "./run";

/** On opening the app with a turn-on or turn-off left unfinished, offers to continue it. */
export function ResumeProtection() {
	const t = useTranslations("protection.resume");
	const lifecycle = useLifecycle();
	useEffect(() => {
		if (!lifecycle) return;
		let gone = false;
		lifecycle
			.resumable()
			.then((direction) => {
				if (gone || !direction || protectionRun.get()?.phase === "running")
					return;
				showAlert(t(direction), undefined, [
					{ text: t("later"), style: "cancel" },
					{
						text: t("continue"),
						onPress: () => {
							router.push("/settings/protection" as never);
							void protectionRun.start(lifecycle, direction);
						},
					},
				]);
			})
			// Nothing to offer; the protection page still has the action.
			.catch(() => undefined);
		return () => {
			gone = true;
		};
	}, [lifecycle, t]);
	return null;
}
