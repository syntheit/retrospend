"use client";

import { passwordReady } from "@retrospend/api-contract";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Sheet } from "~/components/ui/sheet";
import { useToast } from "~/components/ui/toast";
import { KEYS_STATUS_KEY, readKeysStatus } from "~/lib/protection/keys-status";
import {
	useAccountIsKeyed,
	useNewPasswordText,
	useReloadMessage,
	useRotatePassword,
	useSessionSignInSecret,
} from "~/lib/protection/use-sign-in-secret";
import { api } from "~/trpc/react";
import { PasswordRules } from "../protection/password-rules";

/** Change password: three fields, the rules as checks, an explicit Update password. */
export function PasswordSheet({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const t = useTranslations("settingsV2.password");
	const toast = useToast();
	const change = api.profile.changePassword.useMutation();
	const isKeyed = useAccountIsKeyed();
	const rotate = useRotatePassword();
	const signInSecret = useSessionSignInSecret();
	const newPasswordText = useNewPasswordText();
	const reloadMessage = useReloadMessage();
	// Which rules to show. Until it is known the shorter ones stand, and the
	// rotation still refuses a password that is too short for it.
	const keyed =
		useQuery({
			queryKey: KEYS_STATUS_KEY,
			queryFn: () => readKeysStatus(),
			enabled: open,
			retry: false,
		}).data === "keyed";
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [confirm, setConfirm] = useState("");

	// Cleared on close (Cancel, Escape, Save), so no password waits in a
	// closed sheet.
	useEffect(() => {
		if (open) return;
		setCurrent("");
		setNext("");
		setConfirm("");
	}, [open]);

	const field = (
		id: string,
		label: string,
		value: string,
		set: (v: string) => void,
		auto: string,
	) => (
		<div className="flex flex-col gap-2">
			<Label htmlFor={id}>{label}</Label>
			<Input
				autoComplete={auto}
				id={id}
				onChange={(e) => set(e.target.value)}
				type="password"
				value={value}
			/>
		</div>
	);

	return (
		<Sheet
			onOpenChange={onOpenChange}
			onSubmit={async () => {
				// Neither password is sent. With keys the browser rewraps them too.
				if (await isKeyed()) {
					await rotate(current, next);
					toast.saved(t("changed"));
					return;
				}
				const credential = await newPasswordText(next);
				const secret = await signInSecret(current);
				try {
					await change.mutateAsync({
						currentPassword: secret,
						newPassword: credential,
						confirmPassword: credential,
					});
				} catch (e) {
					const reload = reloadMessage(e);
					if (reload) throw new Error(reload);
					// An account with Advanced protection keeps its password until
					// the key set can change with it (K0 decision 6).
					if (
						(e as { data?: { problem?: string } } | null)?.data?.problem ===
						"protected_password"
					)
						throw new Error(t("locked"));
					throw e;
				}
				toast.saved(t("changed"));
			}}
			open={open}
			submitDisabled={!passwordReady({ current, next, confirm, keyed })}
			submitLabel={t("submit")}
			title={t("title")}
		>
			<div className="flex flex-col gap-4">
				{field(
					"pw-current",
					t("current"),
					current,
					setCurrent,
					"current-password",
				)}
				{field("pw-new", t("new"), next, setNext, "new-password")}
				<PasswordRules keyed={keyed} value={next} />
				{field("pw-confirm", t("confirm"), confirm, setConfirm, "new-password")}
				{confirm !== "" && confirm !== next && (
					<p className="text-danger text-meta">{t("mismatch")}</p>
				)}
			</div>
		</Sheet>
	);
}
