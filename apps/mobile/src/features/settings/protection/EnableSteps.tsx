import {
	protectedPasswordMeetsRules,
	TWO_FACTOR_CODE_LENGTH,
} from "@retrospend/api-contract";
import { useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { NotReadyNotice } from "@/features/protection/NotReadyNotice";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { ChangeList } from "@/ui/ChangeList";
import { Glyph } from "@/ui/Glyph";
import { ListGroup, ListRow } from "@/ui/List";
import { Note } from "@/ui/Note";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { FieldError, TextField } from "@/ui/TextField";
import { PasswordRules } from "../security/PasswordRules";
import { LockedList } from "./LockedList";

/** Shown on a page, or in place of a step that cannot go on, when something went wrong; read out at once. */
export function StepError({ text }: { text: string | null }) {
	return text ? (
		<Text
			accessibilityLiveRegion="polite"
			accessibilityRole="alert"
			tone="danger"
		>
			{text}
		</Text>
	) : null;
}

/** E1: what turning protection on changes and what it leaves alone. */
export function WhatStep({ noEmail }: { noEmail: boolean }) {
	const t = useTranslations("protection.enable.what");
	const [listed, setListed] = useState(false);
	const { size, space } = useTheme();
	const line = (key: string, text: string) => ({
		key,
		label: text,
		value: "",
	});
	const list = (
		<ChangeList
			afterChanges={
				listed ? (
					// The group brings its own page gutter; the sheet has one already.
					<View style={{ marginHorizontal: -size.gutter.phone }}>
						<LockedList />
					</View>
				) : (
					// The words line up with the sentence above them.
					<View style={{ alignItems: "flex-start", marginStart: -space[2] }}>
						<TextAction label={t("seeWhich")} onPress={() => setListed(true)} />
					</View>
				)
			}
			changes={[
				line("sealed", t("body")),
				line("shared", t("shared")),
				line("backups", t("backups")),
				line("features", t("features")),
			]}
			holds={[line("unchanged", t("unchanged"))]}
			status="ready"
		/>
	);
	return (
		<View style={{ gap: space[3] }}>
			{noEmail ? <Note tone="attention">{t("noEmail")}</Note> : null}
			{list}
		</View>
	);
}

/** Whether E2 can continue: the new password meets the rules and is typed twice alike. */
export function passwordStepReady(next: string, confirm: string): boolean {
	return protectedPasswordMeetsRules(next) && next === confirm;
}

/** E2: the new password, with its rules, typed twice. Recovery's R4 is the same step with its own sentence (`body`). */
export function PasswordStep({
	next,
	confirm,
	onNext,
	onConfirm,
	disabled,
	body,
}: {
	next: string;
	confirm: string;
	onNext: (value: string) => void;
	onConfirm: (value: string) => void;
	disabled: boolean;
	body?: string;
}) {
	const t = useTranslations("protection.enable.newPassword");
	const tp = useTranslations("mobile.settings.security.password");
	const { space } = useTheme();
	const differs = confirm !== "" && confirm !== next;
	return (
		<View style={{ gap: space[4] }}>
			<Text tone="fg2">{body ?? t("body")}</Text>
			<TextField
				autoComplete="new-password"
				disabled={disabled}
				label={tp("new")}
				onChangeText={onNext}
				secure
				value={next}
			/>
			<PasswordRules keyed value={next} />
			<TextField
				autoComplete="new-password"
				disabled={disabled}
				invalid={differs}
				label={tp("confirm")}
				onChangeText={onConfirm}
				secure
				value={confirm}
			/>
			{differs ? <FieldError>{tp("mismatch")}</FieldError> : null}
		</View>
	);
}

/**
 * E3: the ways back in. The recovery key is the one that exists now; the
 * other two say why they are not there yet (their reason, no action).
 */
export function MethodsStep({
	keyDone,
	onCreateKey,
}: {
	keyDone: boolean;
	onCreateKey: () => void;
}) {
	const t = useTranslations("protection.methods");
	const { color, space, size } = useTheme();
	const later = (key: "device" | "person") => (
		<ListRow
			end={
				<Text tone="fg3" variant="small">
					{t("reason")}
				</Text>
			}
			sub={t(`${key}Body`)}
			title={t(key)}
		/>
	);
	return (
		<View style={{ gap: space[3] }}>
			{/* The sheet has its own gutter, and the group brings one. */}
			<View style={{ marginHorizontal: -size.gutter.phone }}>
				<ListGroup>
					<ListRow
						end={
							keyDone ? (
								<View
									style={{
										flexDirection: "row",
										alignItems: "center",
										gap: space[1],
									}}
								>
									<Glyph
										color={color.positive}
										name="CircleCheck"
										size={size.icon.phone}
									/>
									<Text tone="positive">{t("done")}</Text>
								</View>
							) : (
								<Button
									label={t("createKey")}
									onPress={onCreateKey}
									size="small"
									variant="filled"
								/>
							)
						}
						sub={t("keyBody")}
						title={t("key")}
					/>
					{later("device")}
					{later("person")}
				</ListGroup>
			</View>
		</View>
	);
}

/**
 * Whether the last step can be sent: a password, and when two-factor is on a
 * full code (six digits, the web's rule, so a short code never leaves).
 */
export function confirmYouReady(
	password: string,
	code: string,
	twoFactor: boolean,
): boolean {
	return (
		password !== "" && (!twoFactor || code.length === TWO_FACTOR_CODE_LENGTH)
	);
}

/** The last step's fields: the current password, and the code when two-factor is on. */
export function ConfirmYouStep({
	password,
	code,
	twoFactor,
	onPassword,
	onCode,
	disabled,
	notReady,
}: {
	password: string;
	code: string;
	twoFactor: boolean;
	onPassword: (value: string) => void;
	onCode: (value: string) => void;
	disabled: boolean;
	/** The server says the account still signs in with the typed password. */
	notReady: boolean;
}) {
	const t = useTranslations("protection.enable.confirmYou");
	const ts = useTranslations("mobile.signIn");
	const { space } = useTheme();
	return (
		<View style={{ gap: space[4] }}>
			<Text tone="fg2">{t("body")}</Text>
			<TextField
				autoComplete="current-password"
				disabled={disabled}
				label={ts("password")}
				onChangeText={onPassword}
				secure
				value={password}
			/>
			{twoFactor ? (
				<TextField
					autoComplete="one-time-code"
					disabled={disabled}
					inputMode="numeric"
					label={ts("code")}
					maxLength={TWO_FACTOR_CODE_LENGTH}
					onChangeText={onCode}
					secret
					value={code}
				/>
			) : null}
			{notReady ? <NotReadyNotice /> : null}
		</View>
	);
}

/** The end of the sheet: the notice that says the keys are made and nothing is sealed yet. */
export function DoneStep() {
	const t = useTranslations("protection.enable");
	return <Text tone="fg2">{t("notice")}</Text>;
}
