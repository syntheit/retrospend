"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import {
	type EditFields,
	isStored,
	rebaseEdit,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { toMinor } from "@retrospend/domain/money-minor";
import { draftFromMinor } from "@retrospend/domain/parse";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { useMoneyLocale } from "~/components/money/use-money-locale";
import type { RouterOutputs } from "~/trpc/react";

const recurringSchema = z.object({
	name: z.string().min(1, "Name is required"),
	amount: z.number().positive("Amount must be positive"),
	currency: z.string().length(3),
	categoryId: z.string().min(1, "Please select a category"),
	frequency: z.enum(["WEEKLY", "BIWEEKLY", "MONTHLY", "QUARTERLY", "YEARLY"]),
	nextDueDate: z.date(),
	paymentSource: z.string().optional(),
	autoPay: z.boolean(),
});
export type RecurringFormData = z.infer<typeof recurringSchema>;
type Template = NonNullable<RouterOutputs["recurring"]["get"]>;

/** The form's values, with the amount as its field shows it. */
type Draft = RecurringFormData & { text: string };
const field = (name: keyof Draft) => ({
	names: [name],
	saved: (d: Draft) => d[name] ?? "",
});
const FIELDS = {
	amount: {
		names: ["amount", "currency", "text"],
		saved: (d) => [d.amount, d.currency],
	},
	name: field("name"),
	categoryId: field("categoryId"),
	frequency: field("frequency"),
	nextDueDate: field("nextDueDate"),
	paymentSource: field("paymentSource"),
	autoPay: field("autoPay"),
} satisfies EditFields<Draft, string>;
export type RecurringField = keyof typeof FIELDS;
const NAMES = Object.keys(FIELDS) as RecurringField[];

const draftOf = (template: Template, locale: string): Draft => ({
	name: template.name,
	amount: Number(template.amount),
	currency: template.currency,
	categoryId: template.categoryId ?? "",
	frequency: template.frequency,
	nextDueDate: new Date(template.nextDueDate),
	paymentSource: template.paymentSource ?? "",
	autoPay: template.autoPay,
	text: draftFromMinor(
		toMinor(String(template.amount), template.currency),
		locale,
		template.currency,
	),
});

/** `opened`: the template as the form read it. `mine`: what the person made of it. `now`: as it is saved now. */
export const rebaseTemplate = (
	drafts: Record<"opened" | "mine" | "now", Draft>,
) => rebaseEdit<Draft, RecurringField>({ ...drafts, fields: FIELDS });

/**
 * The recurring form. A template that changes elsewhere while it is edited goes
 * under the form: what the person changed stays, and `moved` names what Save
 * would then replace.
 */
export function useRecurringForm({
	template,
	currency,
	onStored,
}: {
	template: Template | null | undefined;
	currency: string;
	/** A save nobody answered went through. */
	onStored: () => void;
}) {
	const locale = useMoneyLocale();
	const [text, setText] = useState("");
	const [base, setBase] = useState<{ stamp: string; draft: Draft } | null>(
		null,
	);
	const [both, setBoth] = useState<readonly RecurringField[] | null>(null);
	const isSending = useRef(false);
	const lost = useRef<Draft | null>(null);
	const [settled, setSettled] = useState(0);
	const form = useForm<RecurringFormData>({
		resolver: zodResolver(recurringSchema),
		defaultValues: {
			name: "",
			amount: 0,
			currency,
			categoryId: "",
			frequency: "MONTHLY",
			nextDueDate: new Date(),
			paymentSource: "",
			autoPay: true,
		},
	});
	const stamp = template && new Date(template.updatedAt).toISOString();
	const mine: Draft = { ...form.watch(), text };

	// biome-ignore lint/correctness/useExhaustiveDependencies: only a newer template, or the end of a save, does anything here
	useEffect(() => {
		// While a save is on its way, what comes in may be that save.
		if (!template || !stamp || stamp === base?.stamp || isSending.current)
			return;
		const now = draftOf(template, locale);
		const sent = lost.current;
		lost.current = null;
		setBase({ stamp, draft: now });
		const show = ({ text: shown, ...values }: Draft) => {
			form.reset(values);
			setText(shown);
		};
		if (!base) return show(now);
		const opened = base.draft;
		if (sent && isStored({ fields: FIELDS, opened, sent, now })) {
			const typed = rebaseTemplate({ opened: sent, mine, now });
			show(typed.draft);
			if (typed.kept.length === 0) onStored();
			return;
		}
		const next = rebaseTemplate({ opened, mine, now });
		show(next.draft);
		setBoth((m) => [...new Set([...(m ?? []), ...next.both])]);
	}, [stamp, settled]);

	const saved = base?.draft;
	return {
		form,
		text,
		setText,
		/** The template's `updatedAt` the form is made on. */
		stamp: base?.stamp,
		/** What changed elsewhere and here, and the template as it is saved now. */
		moved:
			saved && both
				? {
						saved,
						both: NAMES.filter(
							(f) =>
								both.includes(f) && savesDifferently(FIELDS[f], mine, saved),
						),
					}
				: null,
		sending: () => {
			isSending.current = true;
		},
		/** `isLost`: nobody answered, so it may have gone through. */
		failed: (isLost: boolean) => {
			isSending.current = false;
			if (isLost) lost.current ??= mine;
			setSettled((n) => n + 1);
		},
	};
}
