"use client";

import { TRPCClientError } from "@trpc/client";
import { useSearchParams } from "next/navigation";
import { type ReactNode, Suspense, useState } from "react";
import { AuthPanel } from "~/app/(site)/_components/auth-panel";
import { Button } from "~/components/ui/button";

/** Why a mailed link never will work: used or over, or the address is taken. */
export type LinkFailure = "dead" | "taken";

function failureOf(error: unknown): LinkFailure | null {
	const code = error instanceof TRPCClientError ? error.data?.code : undefined;
	if (code === "NOT_FOUND") return "dead";
	return code === "CONFLICT" ? "taken" : null;
}

/**
 * A page a mailed link opens. It asks first and acts on the button: mail
 * scanners open every link, some with scripts, and a page that acted by itself
 * would verify an address or change one without its owner.
 */
function MailedLink<T>({
	title,
	body,
	button,
	act,
	done,
	failed,
	retry,
}: {
	title: string;
	body?: string;
	button: string;
	act: (token: string) => Promise<T>;
	done: (result: T) => ReactNode;
	failed: (why: LinkFailure) => ReactNode;
	/** Said over the same button when it was neither. */
	retry: string;
}) {
	const token = useSearchParams().get("token");
	const [busy, setBusy] = useState(false);
	const [again, setAgain] = useState(false);
	const [end, setEnd] = useState<ReactNode>(null);

	if (end) return end;
	if (!token) return failed("dead");
	const go = async () => {
		setBusy(true);
		try {
			setEnd(done(await act(token)));
		} catch (error) {
			const why = failureOf(error);
			if (why) setEnd(failed(why));
			else setAgain(true);
		}
		setBusy(false);
	};
	return (
		<AuthPanel busy={busy} description={again ? retry : body} title={title}>
			<Button
				className="w-full"
				kind="primary"
				loading={busy}
				onClick={() => void go()}
			>
				{button}
			</Button>
		</AuthPanel>
	);
}

export function MailedLinkPage<T>(props: Parameters<typeof MailedLink<T>>[0]) {
	return (
		<div className="bg-bg flex min-h-screen items-center justify-center px-4">
			<Suspense>
				<MailedLink {...props} />
			</Suspense>
		</div>
	);
}
