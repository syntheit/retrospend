import { useNetworkState } from "expo-network";
import { useEffect, useRef } from "react";
import { AppState } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { transportFor } from "@/data/transport";
import { useToast } from "@/ui/Toast";
import { announceEntryChange } from "./events";
import { flushEntries, subscribeBusy } from "./queue";

/**
 * Sends what waits in the outbox: when the app opens, when it comes back to
 * the foreground and when the network returns. A write added offline thus
 * reaches the server without anyone opening the composer again. A server that
 * is too busy says when to come back: then, and not sooner. A flush that parks
 * a write says so, since nobody is looking at the composer. Entries of
 * another stream stay where they are until their own sender exists. When the
 * account changes the run stops: nothing of the old account is sent after.
 */
export function useOutboxFlush(): void {
	const t = useTranslations("mobile.composer");
	const toast = useToast();
	const { api, local } = useSession();
	const online = useNetworkState().isInternetReachable !== false;
	// The run depends on the account and the network alone: a toast or a
	// translator that changes between renders must not restart it.
	const say = useRef({ toast, t });
	say.current = { toast, t };

	useEffect(() => {
		if (!api || !local || !online) return;
		const run = new AbortController();
		let notBefore = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const offBusy = subscribeBusy((outbox, seconds) => {
			if (outbox !== local.outbox) return;
			clearTimeout(timer);
			notBefore = Date.now() + seconds * 1000;
			timer = setTimeout(flush, seconds * 1000);
		});
		const flush = async () => {
			if (Date.now() < notBefore) return;
			const report = await flushEntries(local.outbox, api, transportFor(api), {
				signal: run.signal,
			});
			if (run.signal.aborted) return;
			if (report.sent > 0 || report.conflicts > 0) announceEntryChange();
			if (report.conflicts > 0) {
				say.current.toast.show({
					message: say.current.t("toast.parkedBackground", {
						count: report.conflicts,
					}),
				});
			}
		};
		flush();
		const subscription = AppState.addEventListener("change", (next) => {
			if (next === "active") flush();
		});
		return () => {
			run.abort();
			clearTimeout(timer);
			offBusy();
			subscription.remove();
		};
	}, [api, local, online]);
}
