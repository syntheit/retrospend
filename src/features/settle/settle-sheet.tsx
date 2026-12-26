"use client";

import { CircleCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatMoney } from "~/components/money/format";
import { useMoneyLocale } from "~/components/money/use-money-locale";
import { Empty } from "~/components/ui/empty-state";
import { Sheet } from "~/components/ui/sheet";
import { SkeletonRows } from "~/components/ui/skeleton";
import { useToast } from "~/components/ui/toast";
import { Unsure } from "~/features/entry/moved";
import { firstName } from "~/features/people/filter";
import type { PersonIdentityDTO } from "~/features/people/types";
import { useSession } from "~/hooks/use-session";
import { generateId } from "~/lib/id";
import { useSentWrite } from "~/lib/use-sent-write";
import { api, type RouterOutputs } from "~/trpc/react";
import { Changes } from "./settle-changes";
import { SettleForm } from "./settle-form";
import { SettlePreview } from "./settle-preview";
import { useSettle } from "./use-settle";

type Recorded = RouterOutputs["settlement"]["paymentRecord"];

/**
 * Settle up (IMPLEMENTATION §1.2, MONEY-MOVES §1): one payment with one
 * person. A dialog on desktop, a large detent sheet on a phone. It shows
 * the server's preview of exactly what Record writes before Save (R30), then
 * the recorded state, and the toast offers Undo (R15).
 */
export function SettleSheet({
	person,
	scope,
	onClose,
}: {
	person: PersonIdentityDTO | null;
	/** A project id, null for Outside projects; omitted for every scope. */
	scope?: string | null;
	onClose: () => void;
}) {
	// The last person stays rendered while the sheet animates closed. The page
	// keeps this mounted, so each opening is counted: it starts anew, with an id
	// and a key of its own, whichever way the one before it ended.
	const isOpen = person !== null;
	const [shown, setShown] = useState({ person, isOpen, opening: 0 });
	if (isOpen !== shown.isOpen || (person && person !== shown.person))
		setShown({
			person: person ?? shown.person,
			isOpen,
			opening: shown.opening + (isOpen && !shown.isOpen ? 1 : 0),
		});
	if (!shown.person) return null;
	return (
		<SettleSheetFor
			key={`${shown.person.key}-${scope ?? "all"}-${shown.opening}`}
			onClose={onClose}
			open={isOpen}
			person={shown.person}
			scope={scope}
		/>
	);
}

function SettleSheetFor({
	person: full,
	scope,
	open,
	onClose,
}: {
	person: PersonIdentityDTO;
	scope?: string | null;
	open: boolean;
	onClose: () => void;
}) {
	// Sentences use the first name; the face keeps the full name (its color and initials).
	const person = useMemo(
		() => ({ ...full, name: firstName(full.name) }),
		[full],
	);
	const t = useTranslations("settleSheet");
	const locale = useMoneyLocale();
	const toast = useToast();
	const router = useRouter();
	const session = useSession();
	const [done, setDone] = useState<Recorded | null>(null);
	// Frozen from the moment Record is pressed: the write invalidates the
	// settlement reads, and a preview of the old input would only be refused.
	const [recording, setRecording] = useState(false);
	const s = useSettle(person, scope, recording || done !== null);
	const [id] = useState(generateId);
	/** A payment that got no answer is there: the sheet closes on it. */
	const [isFound, setIsFound] = useState(false);
	const sent = useSentWrite({
		isOpen: open,
		typed: s.typed,
		onStored: ({ words, undo }) => {
			setIsFound(true);
			toast.saved(words, { undo });
			onClose();
		},
	});
	const record = api.settlement.paymentRecord.useMutation(sent.options);
	const undoRecord = api.people.undoPayment.useMutation();
	const unconfirm = api.settlement.paymentUnconfirm.useMutation();
	const methods = api.paymentMethod.match.useQuery(
		{ participantType: person.type, participantId: person.id },
		{
			enabled:
				open && person.type === "user" && s.ctx?.direction === "outgoing",
		},
	);
	const c = s.ctx;
	const me = {
		name: session.data?.user.name ?? "",
		imageUrl: session.data?.user.image ?? null,
	};
	const ready =
		!!s.input && !!s.preview && s.preview.value.recorded && !s.previewing;
	const amount =
		s.input && c ? (s.preview?.value.allocation?.amount ?? null) : null;

	const onSubmit = async () => {
		if (sent.isAsking() || !s.input) return false;
		const input = { ...s.input, id };
		const wordsOf = (paid: typeof amount | undefined) =>
			input.matchClaimId
				? t("toast.confirmed", { name: person.name })
				: t(input.direction === "incoming" ? "toast.from" : "toast.to", {
						amount: paid ? formatMoney(paid, { locale }) : "",
						name: person.name,
					});
		const undo = async () => {
			if (input.matchClaimId)
				await unconfirm.mutateAsync({ paymentId: input.matchClaimId });
			else await undoRecord.mutateAsync({ paymentId: id });
			router.refresh();
		};
		setRecording(true);
		const end = await sent
			.send(record, input, { words: wordsOf(amount), undo })
			.finally(() => setRecording(false));
		if (!end) return false;
		router.refresh();
		const { value } = end.answer;
		setDone(end.answer);
		toast.saved(wordsOf(value.recorded ? value.allocation?.amount : null), {
			undo,
		});
		return false;
	};

	const nothing = c && !c.lines.length && !done;
	// The debt that is gone, or too small now, may be what a press that got no
	// answer paid. Save is off then, so nobody would ask.
	const { preview, previewError } = s;
	const refused = useRef(sent.refused);
	refused.current = sent.refused;
	useEffect(() => {
		if (nothing || previewError || preview?.value.recorded === false)
			refused.current(nothing ? undefined : previewError);
	}, [nothing, preview, previewError]);
	// Not said while that payment is looked for, nor once it is found.
	const isEven = nothing && !sent.unsure && !isFound;
	const rule = ruleOf(t, s, person);
	return (
		<Sheet
			cancelLabel={done || isEven ? t("done") : undefined}
			detent="large"
			onOpenChange={(o) => {
				if (!o) onClose();
			}}
			onSubmit={done || isEven ? undefined : onSubmit}
			open={open}
			submitDisabled={
				sent.unsure !== "waiting" && (sent.unsure !== null || !ready)
			}
			submitLabel={
				done || isEven
					? undefined
					: amount
						? t("recordAmount", { amount: formatMoney(amount, { locale }) })
						: t("record")
			}
			title={t("title", { name: person.name })}
		>
			{sent.unsure ? <Unsure state={sent.unsure} /> : null}
			{s.loading || !c || (nothing && !isEven) ? (
				<SkeletonRows count={4} />
			) : done ? (
				<RecordedState done={done} person={person} />
			) : isEven ? (
				<Empty
					hint={t("evenHint", { name: person.name })}
					icon={CircleCheck}
					title={t("even")}
				/>
			) : (
				<div className="flex flex-col gap-6 pb-4">
					<SettleForm
						face={full}
						me={me}
						methods={(methods.data?.compatible ?? []).map((m) => m.type)}
						person={person}
						s={s}
					/>
					<SettlePreview person={person} s={s} />
					{s.previewError?.data?.problem === "rate_out_of_range" ||
					record.error?.data?.problem === "rate_out_of_range" ? (
						<p className="text-danger text-small" role="alert">
							{t("rateOutOfRange")}
						</p>
					) : null}
					{rule ? <p className="text-fg-3 text-meta">{rule}</p> : null}
				</div>
			)}
		</Sheet>
	);
}

/** One line under the preview: why Record is off, or what happens after it. */
function ruleOf(
	t: ReturnType<typeof useTranslations<"settleSheet">>,
	s: ReturnType<typeof useSettle>,
	person: PersonIdentityDTO,
): string | null {
	if (!s.input) return null;
	if (
		s.preview?.value.recorded === false &&
		s.preview.value.reason === "overpay"
	)
		return t("rule.overpay");
	if (s.claimId) return t("rule.claim", { name: person.name });
	if (s.ctx?.direction === "incoming") return t("rule.received");
	return person.onRetrospend
		? t("rule.waits", { name: person.name })
		: t("rule.final", { name: person.name });
}

/** After Record: that it was written, whether it waits, and what changed. */
function RecordedState({
	done,
	person,
}: {
	done: Recorded;
	person: PersonIdentityDTO;
}) {
	const t = useTranslations("settleSheet.recorded");
	const pending = done.value.recorded && done.value.status === "PROPOSED";
	return (
		<div className="flex flex-col gap-4 pb-4">
			<div className="flex flex-col items-center gap-2 py-4 text-center">
				<CircleCheck aria-hidden="true" className="text-positive size-6" />
				<p className="text-fg text-body font-semibold">{t("title")}</p>
				<p className="text-fg-2 text-small">
					{pending ? t("pending", { name: person.name }) : t("final")}
				</p>
			</div>
			<Changes done person={person} preview={done} />
		</div>
	);
}
