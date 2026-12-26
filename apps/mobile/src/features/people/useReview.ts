import { useCallback, useEffect, useRef, useState } from "react";
import { useSession } from "@/auth/session";
import { newClientId } from "@/data/ids";
import type { PaymentPreview } from "@/features/settle/plan";
import { type Failed, failureOf, outcomeOf } from "@/lib/failure";
import { useAskAgain } from "@/lib/useAskAgain";
import { type ReviewRefusal, refusalOf } from "./reviewRefusal";

export type ReviewChoice = "accept" | "reject" | "fix";

export interface Answered {
	/** Takes the answer back (valid for 24 hours, once). */
	undoToken: string;
}

/**
 * Answering a split somebody added you to: the server's dry run of the
 * answer you picked (accept, reject or ask the person to fix it), and the
 * write itself, keyed by one id per distinct request so a retry replays. The
 * preview is kept with the choice it answered; a preview of another choice
 * is never shown and never recorded.
 */
export function useReview(
	expenseId: string,
	choice: ReviewChoice,
	message: string,
	active: boolean,
) {
	const { api } = useSession();
	const [settled, setSettled] = useState<{
		choice: ReviewChoice;
		preview: PaymentPreview | null;
		failed: Failed;
		refusal: ReviewRefusal | null;
	} | null>(null);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<Failed>(false);
	const write = useRef({ body: "", id: newClientId() });

	// Each opening starts clean, with a fresh write id.
	useEffect(() => {
		if (!active) return;
		setSettled(null);
		setFailed(false);
		write.current = { body: "", id: newClientId() };
	}, [active]);

	const body = JSON.stringify({
		choice,
		message: choice === "fix" ? message : "",
	});
	if (write.current.body !== body) write.current = { body, id: newClientId() };

	const asked = useAskAgain(
		active && settled?.choice === choice && settled.failed === "busy",
		undefined,
		active && choice,
	);
	// The message does not change any figure, so the dry run follows the choice only.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `asked` asks again
	useEffect(() => {
		if (!api || !active) return;
		let cancelled = false;
		setSettled(null);
		const shared = api["shared-expenses"];
		const run =
			choice === "accept"
				? shared.previewAccept({ id: expenseId })
				: choice === "reject"
					? shared.previewReject({ id: expenseId })
					: api.corrections.previewAskToFix({ id: expenseId });
		run
			.then((preview) => {
				if (!cancelled)
					setSettled({ choice, preview, failed: false, refusal: null });
			})
			.catch((error) => {
				if (!cancelled)
					setSettled({
						choice,
						preview: null,
						failed: failureOf(error),
						refusal: refusalOf(error),
					});
			});
		return () => {
			cancelled = true;
		};
	}, [api, active, choice, expenseId, asked]);

	const current = settled && settled.choice === choice ? settled : null;
	const preview = current?.preview ?? null;

	const send = useCallback(async (): Promise<Answered | null> => {
		if (!api || busy || !preview) return null;
		setBusy(true);
		setFailed(false);
		const context = { idempotencyKey: write.current.id };
		try {
			const shared = api["shared-expenses"];
			if (choice === "accept") {
				const done = await shared.accept({ id: expenseId }, { context });
				return { undoToken: done.undo };
			}
			if (choice === "reject") {
				const done = await shared.reject({ id: expenseId }, { context });
				return { undoToken: done.undo };
			}
			const done = await api.corrections.askToFix(
				{
					id: expenseId,
					requestId: write.current.id,
					message: message.trim() === "" ? undefined : message,
				},
				{ context },
			);
			return { undoToken: done.undo };
		} catch (error) {
			setFailed(failureOf(error));
			return null;
		} finally {
			setBusy(false);
		}
	}, [api, busy, preview, choice, expenseId, message]);

	const undo = useCallback(
		async (token: string): Promise<Failed> => {
			if (!api) return "error";
			const options = { context: { idempotencyKey: newClientId() } };
			return outcomeOf(
				choice === "fix"
					? api.corrections.undo({ token }, options)
					: api["shared-expenses"].undo({ token }, options),
			);
		},
		[api, choice],
	);

	return {
		preview,
		previewFailed: current?.failed ?? (false as const),
		refusal: current?.refusal ?? null,
		busy,
		failed,
		send,
		undo,
	};
}
