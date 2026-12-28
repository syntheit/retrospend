import { useTranslations } from "use-intl";
import { copyRecoveryKey, saveRecoveryKeyFile } from "./recoveryKeyActions";

/**
 * Copy and Save for the key on screen. Each answers the words to say once it is
 * done, for the step in the sheet to show (null: nothing is known to be done).
 * Both say the same words when they cannot finish: the sheet's error line,
 * never the system's text.
 */
export function useKeyActions({
	keyText,
	account,
	setError,
	session,
}: {
	keyText: string | null;
	account: string;
	setError: (words: string | null) => void;
	/** The sheet's session counter: it moves when the sheet closes, so an action started before is stale. */
	session: { current: number };
}) {
	const t = useTranslations("protection");
	return {
		async copy(): Promise<string | null> {
			if (!keyText) return null;
			const mine = session.current;
			setError(null);
			try {
				await copyRecoveryKey(keyText);
				return mine === session.current ? t("recoveryKey.copied") : null;
			} catch {
				// A failure after the sheet closed belongs to no screen now.
				if (mine === session.current) setError(t("errors.failed"));
				return null;
			}
		},
		async save(): Promise<string | null> {
			if (!keyText) return null;
			const mine = session.current;
			setError(null);
			try {
				const labels = {
					title: t("recoveryKey.fileTitle"),
					account: t("recoveryKey.fileAccount"),
					made: t("recoveryKey.fileMade"),
					key: t("recoveryKey.label"),
					keepSafe: t("recoveryKey.saveBody"),
				};
				const saved = await saveRecoveryKeyFile(labels, { keyText, account });
				return saved && mine === session.current
					? t("recoveryKey.fileSaved")
					: null;
			} catch {
				if (mine === session.current) setError(t("errors.failed"));
				return null;
			}
		},
	};
}
