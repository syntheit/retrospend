import { useTranslations } from "use-intl";
import { lockedRoute } from "@/protection/locked-routes";
import { ListGroup, ListRow } from "@/ui/List";

/** Each locked feature the phone or the web has, by one route of it. */
export const LOCKED_FEATURES = [
	{ name: "import", route: "imports.upload" },
	{ name: "rules", route: "budget.createRule" },
	{ name: "exports", route: "exports.request" },
	{ name: "webhooks", route: "webhooks.create" },
	{ name: "feedback", route: "feedback.submit" },
	{ name: "invites", route: "invite-codes.create" },
] as const;

/** What is different while protected (the mockup's locked features list). */
export function LockedList() {
	const t = useTranslations("protection.locked");
	return (
		<ListGroup>
			{LOCKED_FEATURES.filter((f) => lockedRoute(f.route)).map((f) => (
				<ListRow key={f.name} sub={t("reason")} title={t(f.name)} />
			))}
			<ListRow sub={t("categoriesValue")} title={t("categories")} />
		</ListGroup>
	);
}
