import { router } from "expo-router";
import { useEffect } from "react";
import { useTranslations } from "use-intl";
import { showAlert } from "@/ui/alert";
import { protectionRun } from "./run";
import { useProtectionRun } from "./useProtectionRun";

/**
 * On opening the app with a turn-on or turn-off left unfinished, offers to
 * continue it on the protection page, which asks for the password as the first
 * time.
 */
export function ResumeProtection() {
	const t = useTranslations("protection.resume");
	const { scope, deps } = useProtectionRun();
	useEffect(() => {
		if (!deps) return;
		let gone = false;
		deps.lifecycle
			.resumable()
			.then((direction) => {
				if (gone || !direction || protectionRun.get(scope)?.phase === "running")
					return;
				// Turned off elsewhere is its own question, and comes first.
				if (deps.lifecycle.turnedOffElsewhere?.()) return;
				showAlert(t(direction), undefined, [
					{ text: t("later"), style: "cancel" },
					{
						text: t("continue"),
						onPress: () => {
							// Refused when someone else signed in under the question.
							if (protectionRun.show(scope, direction))
								router.push("/settings/protection" as never);
						},
					},
				]);
			})
			// Nothing to offer; the protection page still has the action.
			.catch(() => undefined);
		return () => {
			gone = true;
		};
	}, [scope, deps, t]);
	return null;
}
