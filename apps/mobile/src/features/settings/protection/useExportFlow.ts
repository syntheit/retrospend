import type { File } from "expo-file-system";
import { useRef, useState, useSyncExternalStore } from "react";
import { useTranslations } from "use-intl";
import { type Kind, saveFile } from "@/lib/share";
import { useToast } from "@/ui/Toast";
import { shareThenDelete } from "../security/exportFiles";
import type { SheetSay } from "./SheetToast";
import { useReadableQuestion } from "./useReadableQuestion";

/** Whether a copy is being made, by whichever button: there is one at a time in the app. */
let isMaking = false;
const listeners = new Set<() => void>();
function setMaking(next: boolean) {
	isMaking = next;
	for (const tell of listeners) tell();
}
const listen = (tell: () => void) => {
	listeners.add(tell);
	return () => listeners.delete(tell);
};
export const useIsExporting = () =>
	useSyncExternalStore(listen, () => isMaking);

/**
 * How every readable copy of a protected account leaves the app: once the person
 * has read what it is, one at a time, and the file is deleted however that
 * ended. `busy`: this one is being made. `blocked`: this one or another is. `sheet`: the sheet it is started from, which says how it ended for as
 * long as it is up; the app's toast is under it.
 *
 * `onOut` runs when nothing more can be done for a copy: it was saved, or handed
 * to a share sheet, which never says what became of it, or it could not be made
 * or saved. Not when the person chose no place for it.
 */
export function useExportFlow({
	sheet,
	onOut,
}: {
	sheet?: SheetSay;
	onOut?: () => void;
}) {
	const t = useTranslations("protection.page");
	const toast = useToast();
	const ask = useReadableQuestion();
	const [busy, setBusy] = useState(false);
	const blocked = useIsExporting();
	const running = useRef(false);
	const say = (message: string) =>
		sheet?.current ? sheet.current(message) : toast.show({ message });

	/** `make` writes the file. */
	async function start(
		make: () => Promise<{ file: File; kind: Kind }>,
	): Promise<void> {
		// Two quick taps ask once.
		if (running.current || isMaking) return;
		running.current = true;
		let isMine = false;
		try {
			// Another one may have been asked about, and begun, in the same moment.
			if (!(await ask()) || isMaking) return;
			isMine = true;
			setMaking(true);
			setBusy(true);
			const { file, kind } = await make();
			const saved = await shareThenDelete(file, (one) => saveFile(one, kind));
			if (saved) say(t("exported"));
			if (saved !== false) onOut?.();
		} catch {
			say(t("exportFailed"));
			onOut?.();
		} finally {
			running.current = false;
			if (isMine) setMaking(false);
			setBusy(false);
		}
	}
	return {
		busy,
		blocked,
		run: (make: Parameters<typeof start>[0]) => void start(make),
	};
}
