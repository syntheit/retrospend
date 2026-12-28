import { useTranslations } from "use-intl";
import type { SendsEmail } from "@/lib/server-info";
import { Text } from "@/ui/Text";
import { type Point, Points } from "./Points";
import { type Ended, endText, whyOf } from "./runEnd";

/** Whether the password changed on the way here: in this sheet, not at all (turned on again), or in an earlier one. */
export type PasswordNews = "new" | "same" | "earlier";

/** It is on: what is different now, and what to do with the key. */
export function OnStep({
	password,
	hadOldKey,
	email,
}: {
	password: PasswordNews;
	/** Another recovery key counted before this. */
	hadOldKey: boolean;
	email: SendsEmail;
}) {
	const t = useTranslations("protection.turnOn");
	const points: Point[] = [
		password === "same"
			? { key: "password", title: t("samePassword"), text: t("signIn") }
			: { key: "password", title: t("newPassword"), text: t("elsewhere") },
		...(hadOldKey
			? [{ key: "old", title: t("oldKey"), text: t("deleteOldKey") }]
			: []),
		{
			key: "key",
			title: t("keepKey"),
			// Alone it is a way back only where a code can be mailed.
			text: email === "yes" ? t("lostPhone") : undefined,
		},
	];
	return <Points points={points} />;
}

/** Whether the server said that nothing was turned on: then the screen says what is as before and what is not. */
export const isKnownOff = (end: Ended): end is Extract<Ended, { ok: false }> =>
	!end.ok &&
	(end.protection === "unprotected" || end.protection === "unchanged");

/** It did not go through, or nobody knows. */
export function NotOnStep({
	end,
	password,
}: {
	end: Extract<Ended, { ok: false }>;
	password: PasswordNews;
}) {
	const t = useTranslations("protection");
	const news: Point[] =
		password === "new"
			? [
					{
						key: "password",
						title: t("turnOn.alreadyNew"),
						text: t("turnOn.alreadyKey"),
					},
				]
			: password === "same"
				? [{ key: "password", title: t("turnOn.samePassword") }]
				: [];
	if (!isKnownOff(end))
		return (
			<>
				<Text accessibilityRole="alert">{endText(end, t)}</Text>
				<Points points={news} />
			</>
		);
	return (
		<>
			{end.stopped ? null : (
				<Text accessibilityRole="alert">{whyOf(end, t)}</Text>
			)}
			<Points
				points={[{ key: "data", title: t("turnOn.dataAsBefore") }, ...news]}
			/>
		</>
	);
}
