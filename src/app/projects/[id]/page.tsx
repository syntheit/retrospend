import { isProtected } from "@retrospend/api-contract/protection-state";
import { headers } from "next/headers";
import { ProjectPage } from "~/features/project/project-page";
import { SharedProjectPage } from "~/features/project/shared/shared-page";
import { ProtectedShell } from "~/features/protection/protected-shell";
import { getWebSession } from "~/server/better-auth/web-session";
import { db } from "~/server/db";
import { api, HydrateClient } from "~/trpc/server";
import { isProjectMember } from "~/server/services/project/page-view";

type Params = Promise<{ id: string }>;
type Search = Promise<Record<string, string | string[] | undefined>>;

/**
 * A signed-in member gets the project page. Everyone else (a guest, a viewer
 * link, an invite or resume link, the public, a signed-in person who is not
 * in the project) gets the shared page, which reads with the tokens in their
 * browser.
 */
export default async function Page({
	params,
	searchParams,
}: {
	params: Params;
	searchParams: Search;
}) {
	const session = await getWebSession(await headers());
	const search = await searchParams;
	const { id } = await params;
	const member =
		session?.user.isActive === true &&
		(await isProjectMember(db, id, session.user.id));
	// A protected member gets the notice the dashboard shows (no page under it),
	// invite and resume links too: the shared page would call a refused route.
	if (member && isProtected(session.user.protectionState)) {
		return (
			<ProtectedShell
				isAdmin={(session.user as { role?: string }).role === "ADMIN"}
			>
				{null}
			</ProtectedShell>
		);
	}
	if (!member || search.invite || search.guestResume)
		return <SharedProjectPage id={id} />;
	// The member's settings (number format) are in the page before it hydrates,
	// as in the dashboard layout, so amounts do not change after first paint.
	await api.settings.getGeneral.prefetch();
	return (
		<HydrateClient>
			<ProjectPage id={id} />
		</HydrateClient>
	);
}
