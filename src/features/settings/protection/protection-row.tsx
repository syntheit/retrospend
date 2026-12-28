"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useId, useMemo, useState } from "react";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { useToast } from "~/components/ui/toast";
import { useProtectedAccount } from "~/features/protection/protected-account";
import { NewKeySheet } from "~/features/recovery/new-key-sheet";
import { useSession } from "~/hooks/use-session";
import { KEYS_STATUS_KEY, readKeysStatus } from "~/lib/protection/keys-status";
import { webNewKeyCallbacks } from "~/lib/protection/new-key";
import { api } from "~/trpc/react";
import { SettingRow } from "../setting-row";

/**
 * The Advanced protection row of Security. Not drawn until the server says it
 * offers protection (a flag that has not loaded, or is off, shows nothing), or
 * that this account has it on. Then: loading, could not load with Retry, On, or
 * where to turn it on, and Make new key beside either for an account with keys,
 * while the server takes one (its route is off with the flag).
 * Turning it on is the phone app's only: whoever serves this page could read a
 * password typed here and the keys made of it (threat-model.md section 9).
 *
 * "On" is what the server said when it drew the page, like the rest of the
 * page: it says nothing of whether the data is sealed. The phone keeps its own
 * record of that and is the one to believe when they differ.
 */
export function ProtectionRow() {
	const t = useTranslations("protection");
	const toast = useToast();
	const { data: session } = useSession();
	const flags = api.system.getFeatureFlags.useQuery();
	const isOn = useProtectedAccount();
	const takesKeys = flags.data?.advancedProtection === true;
	const offered = isOn || takesKeys;
	const status = useQuery({
		queryKey: KEYS_STATUS_KEY,
		queryFn: () => readKeysStatus(),
		enabled: offered,
		retry: false,
	});
	const [newKeyOpen, setNewKeyOpen] = useState(false);
	// The row's words, which name why its button is off or what it retries.
	const metaId = useId();
	// When the key is made, for the saved file; set when the sheet opens.
	const [made, setMade] = useState(() => new Date());
	const user = session?.user;
	const id = user?.id;
	const email = user?.email;
	// One set of callbacks for the sheet's life: it remembers the drafts it made.
	const newKey = useMemo(
		() => (id && email ? webNewKeyCallbacks({ id, email }) : null),
		[id, email],
	);
	if (!offered || !user) return null;

	const row = (meta: React.ReactNode, action?: React.ReactNode) => (
		<SettingRow
			label={t("row.title")}
			meta={action ? <span id={metaId}>{meta}</span> : meta}
		>
			{action}
		</SettingRow>
	);
	if (status.isPending) return row(<Skeleton className="w-24" shape="line" />);
	if (status.isError)
		return row(
			t("row.loadFailed"),
			<Button
				aria-describedby={metaId}
				kind="secondary"
				onClick={() => void status.refetch()}
				size="sm"
			>
				{t("row.retry")}
			</Button>,
		);
	const state = t(isOn ? "row.on" : "row.inApp");
	if (status.data === "keyed" && takesKeys)
		return (
			<>
				{row(
					state,
					<Button
						aria-describedby={metaId}
						disabled={!newKey}
						kind="secondary"
						onClick={() => {
							setMade(new Date());
							setNewKeyOpen(true);
						}}
						size="sm"
					>
						{t("row.makeNewKey")}
					</Button>,
				)}
				{newKey && (
					<NewKeySheet
						account={user.email}
						made={made}
						makeKey={newKey.makeKey}
						onDone={() => toast.saved(t("toast.newKeySaved"))}
						onOpenChange={setNewKeyOpen}
						open={newKeyOpen}
						save={newKey.save}
					/>
				)}
			</>
		);

	return row(state);
}
