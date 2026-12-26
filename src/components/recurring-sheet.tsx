"use client";

import { fromMinor, money } from "@retrospend/domain/money-minor";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { MoneyInput } from "~/components/money/money-input";
import { MovedRecurring } from "~/components/moved-recurring";
import { RecurringCategoryField } from "~/components/recurring-category-field";
import { DatePicker } from "~/components/ui/date-picker";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "~/components/ui/select";
import { Sheet } from "~/components/ui/sheet";
import { Switch } from "~/components/ui/switch";
import { useToast } from "~/components/ui/toast";
import { Unsure } from "~/features/entry/moved";
import { useExchangeRates } from "~/hooks/use-exchange-rates";
import { generateId } from "~/lib/id";
import { api, type RouterOutputs } from "~/trpc/react";
import { CurrencyEstimate } from "./recurring-estimate";
import { type RecurringFormData, useRecurringForm } from "./use-recurring-form";

/** The form of a recurring expense, over the saved one it was opened with. */
export function RecurringSheet({
	template,
	currency,
	homeCurrency,
	open,
	onClose,
}: {
	/** Null adds a new one. */
	template: RouterOutputs["recurring"]["get"] | null;
	currency: string;
	homeCurrency: string;
	open: boolean;
	onClose: () => void;
}) {
	const t = useTranslations("recurring");
	const toast = useToast();
	const utils = api.useUtils();
	const [newId] = useState(generateId);
	const createMutation = api.recurring.create.useMutation();
	const updateMutation = api.recurring.update.useMutation();
	const sayDone = (isNew: boolean) => {
		utils.recurring.list.invalidate();
		toast.saved(t(isNew ? "subscriptionCreated" : "subscriptionUpdated"));
	};
	const edit = useRecurringForm({
		template,
		currency,
		read: () =>
			utils.recurring.get
				.fetch({ id: template?.id ?? newId }, { staleTime: 0 })
				.catch((error) => {
					if (error?.data?.code === "NOT_FOUND") return null;
					throw error;
				}),
		cancel: () =>
			void utils.recurring.get.cancel({ id: template?.id ?? newId }),
		onSaved: () => {
			sayDone(template === null);
			onClose();
		},
		onFailed: () => sayFailed(),
	});
	const { row } = edit;
	const saved = row.base;
	const {
		register,
		handleSubmit,
		watch,
		setValue,
		formState: { errors },
	} = edit.form;

	const watchedCurrency = watch("currency");
	const watchedAmount = watch("amount");

	const { getDefaultRate, isLoading: isRateLoading } = useExchangeRates({
		currency: watchedCurrency,
		enabled: watchedCurrency !== homeCurrency && !!watchedAmount,
		preferFavorites: true,
	});

	const activeRate = getDefaultRate();

	const sayFailed = () =>
		toast.failed(
			t(saved ? "subscriptionUpdateFailed" : "subscriptionCreateFailed"),
		);
	const onSubmit = async (data: RecurringFormData) => {
		if (saved) {
			await updateMutation.mutateAsync({
				id: saved.id,
				expectedUpdatedAt: edit.stamp,
				...data,
				categoryId: data.categoryId || null,
				paymentSource: data.paymentSource || null,
			});
		} else {
			await createMutation.mutateAsync({
				...data,
				id: newId,
				categoryId: data.categoryId || undefined,
				paymentSource: data.paymentSource || undefined,
			});
		}
		sayDone(!saved);
	};

	// The sheet closes itself after a good save; an invalid form keeps it open.
	const submitSheet = async () => {
		if (!row.begin()) return false;
		let isSaved = false;
		try {
			await handleSubmit(async (data) => {
				await onSubmit(data);
				isSaved = true;
			})();
		} catch (error) {
			if (!(await row.failed(error))) sayFailed();
		}
		return isSaved;
	};

	return (
		<Sheet
			description={
				saved
					? t("editSubscriptionDescription")
					: t("newSubscriptionDescription")
			}
			onOpenChange={(next) => !next && onClose()}
			onSubmit={submitSheet}
			open={open}
			submitDisabled={row.unsure === "checking"}
			submitLabel={saved ? t("updateSubscription") : t("createSubscription")}
			title={saved ? t("editSubscription") : t("newSubscription")}
		>
			<div className="space-y-4">
				{row.unsure ? (
					<Unsure state={row.unsure} />
				) : row.moved ? (
					<MovedRecurring both={row.moved} saved={row.saved} />
				) : null}
				{/* Name */}
				<div className="space-y-2">
					<Label htmlFor="name">{t("fieldName")}</Label>
					<Input
						id="name"
						{...register("name")}
						placeholder={t("fieldNamePlaceholder")}
					/>
					{errors.name && (
						<p className="text-destructive text-sm">{errors.name.message}</p>
					)}
				</div>

				{/* Amount and Currency */}
				<div className="space-y-2">
					<Label htmlFor="amount">{t("fieldAmount")}</Label>
					<MoneyInput
						currency={watchedCurrency}
						id="amount"
						onChange={(text, result) => {
							edit.setText(text);
							setValue(
								"amount",
								result.ok
									? Number(fromMinor(money(result.minor, watchedCurrency)))
									: 0,
								{ shouldDirty: true },
							);
						}}
						onCurrencyChange={(value) => setValue("currency", value)}
						value={edit.text}
					/>
					<CurrencyEstimate
						amount={watchedAmount}
						currency={watchedCurrency}
						homeCurrency={homeCurrency}
						isLoading={isRateLoading}
						rate={activeRate?.rate}
					/>
					{errors.amount && (
						<p className="text-destructive text-sm">{errors.amount.message}</p>
					)}
				</div>

				{/* Payment Source */}
				<div className="space-y-2">
					<Label htmlFor="paymentSource">{t("fieldPaymentSource")}</Label>
					<Input
						id="paymentSource"
						{...register("paymentSource")}
						placeholder={t("fieldPaymentSourcePlaceholder")}
					/>
					{errors.paymentSource && (
						<p className="text-destructive text-sm">
							{errors.paymentSource.message}
						</p>
					)}
				</div>

				{/* Category */}
				<div className="space-y-2">
					<Label>{t("fieldCategory")}</Label>
					<RecurringCategoryField
						onChange={(id) =>
							setValue("categoryId", id, { shouldValidate: true })
						}
						value={watch("categoryId")}
					/>
					{errors.categoryId && (
						<p className="text-destructive text-sm">
							{errors.categoryId.message}
						</p>
					)}
				</div>

				{/* Frequency */}
				<div className="space-y-2">
					<Label htmlFor="recurring-frequency">{t("fieldFrequency")}</Label>
					<Select
						onValueChange={(value) =>
							setValue("frequency", value as RecurringFormData["frequency"])
						}
						value={watch("frequency")}
					>
						<SelectTrigger id="recurring-frequency">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="WEEKLY">{t("frequencyWeekly")}</SelectItem>
							<SelectItem value="BIWEEKLY">{t("frequencyBiweekly")}</SelectItem>
							<SelectItem value="MONTHLY">{t("frequencyMonthly")}</SelectItem>
							<SelectItem value="QUARTERLY">
								{t("frequencyQuarterly")}
							</SelectItem>
							<SelectItem value="YEARLY">{t("frequencyYearly")}</SelectItem>
						</SelectContent>
					</Select>
				</div>

				{/* Next Due Date */}
				<div className="space-y-2">
					<Label>{t("fieldNextDueDate")}</Label>
					<DatePicker
						date={watch("nextDueDate")}
						onSelect={(date) => date && setValue("nextDueDate", date)}
					/>
				</div>

				{/* Record automatically */}
				<div className="flex items-center justify-between gap-4">
					<Label htmlFor="recurring-auto-record">{t("fieldAutoPay")}</Label>
					<Switch
						checked={watch("autoPay")}
						id="recurring-auto-record"
						onCheckedChange={(checked) => setValue("autoPay", checked)}
					/>
				</div>
			</div>
		</Sheet>
	);
}
