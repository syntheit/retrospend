import { recoveryKeyFileName } from "@retrospend/crypto/client";
import { useMemo } from "react";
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
	onFile,
}: {
	keyText: string | null;
	account: string;
	setError: (words: string | null) => void;
	/** The sheet's session counter: it moves when the sheet closes, so an action started before is stale. */
	session: { current: number };
	/** The system took a file of this name. iOS does not say whether it was kept. */
	onFile?: (name: string) => void;
}) {
	const t = useTranslations("protection");
	// One key is one file, whenever and however often it is saved.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new key is made now
	const made = useMemo(() => new Date(), [keyText]);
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
				const file = { keyText, account, made };
				const saved = await saveRecoveryKeyFile(labels, file);
				if (mine !== session.current) return null;
				if (saved !== false) onFile?.(recoveryKeyFileName(made));
				return saved ? t("recoveryKey.fileSaved") : null;
			} catch {
				if (mine === session.current) setError(t("errors.failed"));
				return null;
			}
		},
	};
}
