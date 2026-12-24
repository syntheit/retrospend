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
import { ISSUE_ACTIONS, type IssueKind } from "./issueKinds";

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
 * Why it is listed. Nothing refused a change that waits for an earlier one, or
 * a link whose shared write nobody can vouch for any more.
 */
function reasonOf(issue: Issue) {
	if (issue.kind === "refused") {
		if (issue.error.code === "held") return "held";
		if (issue.error.code === "answer_expired") return "unconfirmed";
	}
	return issue.kind as IssueKind;
}

/** One refused change or suspect record, with the actions its kind has (issueKinds.ts). */
export function ProtectedIssue({ issue }: { issue: Issue }) {
	const t = useTranslations("protection.issues");
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.composer");
	const lifecycle = useLifecycle();
	const toast = useToast();
	const { space } = useTheme();
	const [busy, setBusy] = useState(false);
	const kind = issue.kind as IssueKind;
	const actions = ISSUE_ACTIONS[kind];
	const name =
		nameOf(issue) ??
		t("action" in issue ? "change" : kind === "dropped" ? "upload" : "record");
	const put = actions.away === "dismiss" ? tc("dismiss") : ts("sync.discard");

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
					{t(reasonOf(issue))}
				</Text>
			</View>
			<View style={{ flexDirection: "row", flexWrap: "wrap" }}>
				{actions.retry ? (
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
				) : null}
				{actions.away ? (
					<TextAction
						accessibilityLabel={`${put}, ${name}`}
						disabled={busy}
						label={put}
						onPress={() =>
							void run(async () => {
								await lifecycle?.discard(issue.id);
								return true;
							})
						}
						tone={actions.away === "discard" ? "danger" : "brand"}
					/>
				) : null}
			</View>
		</View>
	);
}
