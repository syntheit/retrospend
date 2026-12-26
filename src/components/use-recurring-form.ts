"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import type { Merge } from "@retrospend/domain/edit-rebase";
import { toMinor } from "@retrospend/domain/money-minor";
import { draftFromMinor } from "@retrospend/domain/parse";
import { dayKey } from "@retrospend/domain/time-zone";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { useMoneyLocale } from "~/components/money/use-money-locale";
import { useSavedRow } from "~/lib/use-saved-row";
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
	// The server keeps the day, at the start of it.
	nextDueDate: {
		names: ["nextDueDate"],
		saved: (d) => dayKey(d.nextDueDate),
	},
	paymentSource: field("paymentSource"),
	autoPay: field("autoPay"),
} satisfies Merge<Draft, string>["fields"];
export type RecurringField = keyof typeof FIELDS;
export const RECURRING: Merge<Draft, RecurringField> = { fields: FIELDS };

const stampOf = (template: Template) =>
	new Date(template.updatedAt).toISOString();

const templateDraft = (template: Template, locale: string): Draft => ({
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

/** The recurring form, over the template it was opened with (lib/use-saved-row.ts). */
export function useRecurringForm({
	template,
	currency,
	...rest
}: {
	/** Null for a new one. */
	template: Template | null;
	currency: string;
	read: () => Promise<Template | null>;
	cancel: () => void;
	onSaved: () => void;
	onFailed: () => void;
}) {
	const locale = useMoneyLocale();
	const [blank] = useState<Draft>(() => ({
		name: "",
		amount: 0,
		currency,
		categoryId: "",
		frequency: "MONTHLY",
		nextDueDate: new Date(),
		paymentSource: "",
		autoPay: true,
		text: "",
	}));
	const draftOf = (row: Template | null) =>
		row ? templateDraft(row, locale) : blank;
	const [{ text: startText, ...start }] = useState(() => draftOf(template));
	const [text, setText] = useState(startText);
	const form = useForm<RecurringFormData>({
		resolver: zodResolver(recurringSchema),
		defaultValues: start,
	});
	const row = useSavedRow({
		opened: template,
		draftOf,
		draft: { ...form.watch(), text },
		setDraft: ({ text: shown, ...values }) => {
			form.reset(values);
			setText(shown);
		},
		merge: RECURRING,
		stampOf,
		...rest,
	});
	return {
		form,
		text,
		setText,
		row,
		/** The template's `updatedAt` the form is made on. */
		stamp: row.base ? stampOf(row.base) : undefined,
	};
}
