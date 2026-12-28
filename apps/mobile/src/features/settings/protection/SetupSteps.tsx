import { TWO_FACTOR_CODE_LENGTH } from "@retrospend/api-contract";
import { type ReactNode, useRef } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { NotReadyNotice } from "@/features/protection/NotReadyNotice";
import type { SendsEmail } from "@/lib/server-info";
import { useTheme } from "@/theme";
import { ListGroup, ListRow } from "@/ui/List";
import { Note } from "@/ui/Note";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { FieldError, TextField, type TextInputHandle } from "@/ui/TextField";
import { PasswordRules } from "../security/PasswordRules";
import { passwordStepReady } from "./EnableSteps";
import { LockedList } from "./LockedList";
import { Points } from "./Points";
import type { Reason } from "./run";
import type { SetupFields, SetupState } from "./useSetup";

/**
 * All that matters before anything is typed: what the server can no longer read
 * and still can, the website, the features, what the person has to do, and the
 * way back. `isNew`: keys and a new password come next. `isForeign`: the account
 * has keys already, which may be the person's own from another phone.
 */
export function WhatStep({
	isNew,
	isForeign,
	email,
	blocker,
	onFeatures,
}: {
	isNew: boolean;
	isForeign: boolean;
	email: SendsEmail;
	/** What the server, or this phone, would refuse it for now. */
	blocker: Reason | null;
	onFeatures: () => void;
}) {
	const t = useTranslations("protection.enable.what");
	const tr = useTranslations("protection.reason");
	const { space } = useTheme();
	return (
		<View style={{ gap: space[3] }}>
			{blocker ? <Note tone="attention">{tr(blocker)}</Note> : null}
			{email === "no" ? <Note tone="attention">{t("noEmail")}</Note> : null}
			<Points
				points={[
					{ key: "sealed", title: t("sealedTitle"), text: t("sealed") },
					{ key: "open", title: t("openTitle"), text: t("open") },
					{ key: "web", title: t("webTitle"), text: t("web") },
					{
						key: "features",
						title: t("featuresTitle"),
						action: <TextAction label={t("seeWhich")} onPress={onFeatures} />,
					},
					...(isNew ? [{ key: "youDo", title: t("youDo") }] : []),
					...(isNew && isForeign
						? [{ key: "oldKey", title: t("oldKeyTitle"), text: t("oldKey") }]
						: []),
					{ key: "off", title: t("offTitle"), text: t("off") },
				]}
			/>
		</View>
	);
}

/** Which features stop, and what goes on. */
export function FeaturesStep() {
	const t = useTranslations("protection");
	const { size, space } = useTheme();
	return (
		// The groups bring their own page gutter; the sheet has one already.
		<View style={{ gap: space[3], marginHorizontal: -size.gutter.phone }}>
			<LockedList plain />
			<View style={{ paddingHorizontal: size.gutter.phone }}>
				<Text accessibilityRole="header" weight="semibold">
					{t("locked.works")}
				</Text>
			</View>
			<ListGroup>
				<ListRow sub={t("locked.exportHere")} title={t("page.export")} />
			</ListGroup>
		</View>
	);
}

/** The password that opens the data after this, in one field that says which one it is. */
export function OnePasswordStep({
	isNew,
	body,
	value,
	disabled,
	onType,
	onSubmit,
	children,
}: {
	/** The one the person chose when they set this up. */
	isNew: boolean;
	body?: string;
	value: string;
	disabled: boolean;
	onType: (value: string) => void;
	onSubmit: () => void;
	children?: ReactNode;
}) {
	const t = useTranslations("protection.enable");
	const { space } = useTheme();
	return (
		<View style={{ gap: space[4] }}>
			{body ? <Text tone="fg2">{body}</Text> : null}
			<TextField
				autoComplete="current-password"
				disabled={disabled}
				label={isNew ? t("finish.password") : t("yourPassword")}
				onChangeText={onType}
				onSubmitEditing={onSubmit}
				returnKeyType="go"
				secure
				value={value}
			/>
			{children}
		</View>
	);
}

/** Whether Turn on can be pressed: every field is filled in, and the new password keeps the rules and is typed twice alike. */
export function setupReady(
	{ next, again, current, code }: SetupFields,
	twoFactor: boolean,
): boolean {
	return (
		current !== "" &&
		passwordStepReady(next, again) &&
		(!twoFactor || code.length === TWO_FACTOR_CODE_LENGTH)
	);
}

/**
 * The one screen with passwords: the current one, the new one twice, and the
 * code where the account has two-factor, last because it expires. A refusal is
 * said at the field it is about.
 */
export function NewPasswordsStep({
	state,
	twoFactor,
	isFixed,
	onChoose,
	onType,
	onSubmit,
	onFocusAt,
}: {
	state: SetupState;
	twoFactor: boolean;
	/** The keys went out with this new password: only another set of keys takes another one. */
	isFixed: boolean;
	/** The way to that; absent while the server may still have taken them. */
	onChoose?: () => void;
	onType: (fields: Partial<SetupFields>) => void;
	onSubmit: () => void;
	/** Where the field that is typed in starts, to scroll it into sight. */
	onFocusAt: (y: number) => void;
}) {
	const t = useTranslations("protection");
	const tp = useTranslations("mobile.settings.security.password");
	const ts = useTranslations("mobile.signIn");
	const { space } = useTheme();
	const { next, again, current, code, busy, failed } = state;
	const refs = {
		next: useRef<TextInputHandle>(null),
		again: useRef<TextInputHandle>(null),
		code: useRef<TextInputHandle>(null),
	};
	const at = useRef<Record<string, number>>({});
	/** The first field the person can go on with. */
	const after = (name: "current" | "next" | "again") => () => {
		if (name === "current" && !isFixed) return refs.next.current?.focus();
		if (name === "next") return refs.again.current?.focus();
		if (twoFactor) return refs.code.current?.focus();
		onSubmit();
	};
	/** A field with its refusal under it, whose place is known. */
	const field = (name: string, input: ReactNode, error?: string | false) => (
		<View
			key={name}
			onLayout={(event) => {
				at.current[name] = event.nativeEvent.layout.y;
			}}
			style={{ gap: space[1] }}
		>
			{input}
			{error ? <FieldError>{error}</FieldError> : null}
		</View>
	);
	const typing = (name: string) => (is: boolean) => {
		if (is) onFocusAt(at.current[name] ?? 0);
	};
	const isWrong = failed?.code === "wrongPassword";
	const isSame = failed?.code === "samePassword";
	const isWrongCode = failed?.code === "wrongCode";
	const differs = again !== "" && again !== next;
	const last = (name: "again" | "current") =>
		!twoFactor && (name === "again" || isFixed) ? "go" : "next";
	return (
		<View style={{ gap: space[4] }}>
			<Text tone="fg2">{t("enable.newPassword.body")}</Text>
			{field(
				"current",
				<TextField
					autoComplete="current-password"
					disabled={busy}
					invalid={isWrong}
					label={tp("current")}
					onChangeText={(value) => onType({ current: value })}
					onSubmitEditing={after("current")}
					onTypingChange={typing("current")}
					returnKeyType={last("current")}
					secure
					value={current}
				/>,
				isWrong && t("errors.wrongPassword"),
			)}
			{field(
				"next",
				<TextField
					autoComplete="new-password"
					disabled={busy || isFixed}
					inputRef={refs.next}
					invalid={isSame}
					label={tp("new")}
					onChangeText={(value) => onType({ next: value })}
					onSubmitEditing={after("next")}
					onTypingChange={typing("next")}
					returnKeyType="next"
					secure
					value={next}
				/>,
				isSame && t("errors.samePassword"),
			)}
			<PasswordRules keyed value={next} />
			{field(
				"again",
				<TextField
					autoComplete="new-password"
					disabled={busy || isFixed}
					inputRef={refs.again}
					invalid={differs}
					label={t("enable.newPassword.again")}
					onChangeText={(value) => onType({ again: value })}
					onSubmitEditing={after("again")}
					onTypingChange={typing("again")}
					returnKeyType={last("again")}
					secure
					value={again}
				/>,
				differs && tp("mismatch"),
			)}
			{isFixed && onChoose ? (
				<View style={{ alignItems: "flex-start", marginStart: -space[2] }}>
					<TextAction
						disabled={busy}
						label={t("enable.newPassword.choose")}
						onPress={onChoose}
					/>
				</View>
			) : null}
			{twoFactor
				? field(
						"code",
						<TextField
							autoComplete="one-time-code"
							disabled={busy}
							inputMode="numeric"
							inputRef={refs.code}
							invalid={isWrongCode}
							label={ts("code")}
							maxLength={TWO_FACTOR_CODE_LENGTH}
							onChangeText={(value) => onType({ code: value })}
							onSubmitEditing={onSubmit}
							onTypingChange={typing("code")}
							returnKeyType="go"
							secret
							value={code}
						/>,
						isWrongCode && t("errors.wrongCode"),
					)
				: null}
			{failed?.code === "notMoved" ? <NotReadyNotice /> : null}
		</View>
	);
}
