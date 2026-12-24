import type { Issue } from "@retrospend/device-server";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useLifecycle } from "@/protection/lifecycle-context";
import { useTheme } from "@/theme";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { useToast } from "@/ui/Toast";
import { announceEntryChange } from "./events";

/** What the protected store could not take, read again whenever it changes. */
export function useProtectionIssues(): Issue[] {
	const lifecycle = useLifecycle();
	const [issues, setIssues] = useState<Issue[]>([]);
	useEffect(() => {
		if (!lifecycle) return setIssues([]);
		let gone = false;
		const read = () => {
			lifecycle
				.issues()
				.then((found) => {
					if (!gone) setIssues(found);
				})
				// The last list stays: an unread one is not an empty one.
				.catch(() => undefined);
		};
		read();
		const stop = lifecycle.subscribe(read);
		return () => {
			gone = true;
			stop();
		};
	}, [lifecycle]);
	return issues;
}

/** What the person typed, when the change has a name of its own. */
function nameOf(issue: Issue): string | null {
	if (!("action" in issue)) return null;
	const input = issue.action.input as {
		title?: unknown;
		name?: unknown;
	} | null;
	const name = input?.title ?? input?.name;
	return typeof name === "string" && name !== "" ? name : null;
}

/**
 * One refused change or suspect record. Two phones' clash is only news (the
 * later change stayed), so it can be discarded and not tried again.
 */
export function ProtectedIssue({ issue }: { issue: Issue }) {
	const t = useTranslations("protection.issues");
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.composer");
	const lifecycle = useLifecycle();
	const toast = useToast();
	const { space } = useTheme();
	const [busy, setBusy] = useState(false);
	const name = nameOf(issue) ?? t("action" in issue ? "change" : "record");

	async function run(job: () => Promise<boolean>) {
		if (busy) return;
		setBusy(true);
		const ok = await job().catch(() => false);
		setBusy(false);
		announceEntryChange();
		if (!ok) toast.show({ message: ts("sync.retryFailed") });
	}

	return (
		<View style={{ gap: space[1] }}>
			<View accessible style={{ gap: space[1] }}>
				<Text numberOfLines={1}>{name}</Text>
				<Text tone="fg2" variant="small">
					{t(issue.kind)}
				</Text>
			</View>
			<View style={{ flexDirection: "row", flexWrap: "wrap" }}>
				{issue.kind === "overwritten" ? null : (
					<TextAction
						accessibilityLabel={`${tc("retry")}, ${name}`}
						disabled={busy}
						label={tc("retry")}
						onPress={() =>
							void run(
								async () => (await lifecycle?.retry(issue.id))?.ok === true,
							)
						}
					/>
				)}
				<TextAction
					accessibilityLabel={`${ts("sync.discard")}, ${name}`}
					disabled={busy}
					label={ts("sync.discard")}
					onPress={() =>
						void run(async () => {
							await lifecycle?.discard(issue.id);
							return true;
						})
					}
					tone="danger"
				/>
			</View>
		</View>
	);
}
