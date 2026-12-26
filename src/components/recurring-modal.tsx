"use client";

import { fromMinor, money } from "@retrospend/domain/money-minor";
import { useTranslations } from "next-intl";
import { MoneyInput } from "~/components/money/money-input";
import { MovedRecurring } from "~/components/moved-recurring";
import { RecurringCategoryField } from "~/components/recurring-category-field";
import { Button } from "~/components/ui/button";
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
import { useExchangeRates } from "~/hooks/use-exchange-rates";
import { isStale, isUnanswered } from "~/lib/stale";
import { api } from "~/trpc/react";
import { CurrencyEstimate } from "./recurring-estimate";
import { type RecurringFormData, useRecurringForm } from "./use-recurring-form";

interface RecurringModalProps {
	templateId?: string | null;
	open: boolean;
	onClose: () => void;
}

export function RecurringModal({
	templateId,
	open,
	onClose,
}: RecurringModalProps) {
	const t = useTranslations("recurring");
	const toast = useToast();
	const utils = api.useUtils();
	const { data: settings } = api.settings.getGeneral.useQuery();
	const { data: template, refetch } = api.recurring.get.useQuery(
		{ id: templateId ?? "" },
		{ enabled: !!templateId },
	);

	const createMutation = api.recurring.create.useMutation({
		onSuccess: () => {
			utils.recurring.list.invalidate();
			toast.saved(t("subscriptionCreated"));
		},
		onError: () => {
			toast.failed(t("subscriptionCreateFailed"));
		},
	});

	const updateMutation = api.recurring.update.useMutation({
		onSuccess: () => {
			utils.recurring.list.invalidate();
			toast.saved(t("subscriptionUpdated"));
		},
		onError: (error) => {
			if (!isStale(error)) toast.failed(t("subscriptionUpdateFailed"));
		},
	});

	const edit = useRecurringForm({
		template,
		currency: settings?.defaultCurrency ?? "USD",
		onStored: () => {
			utils.recurring.list.invalidate();
			toast.saved(t("subscriptionUpdated"));
			onClose();
		},
	});
	const {
		register,
		handleSubmit,
		watch,
		setValue,
		formState: { errors },
	} = edit.form;

	const watchedCurrency = watch("currency");
	const watchedAmount = watch("amount");
	const homeCurrency = settings?.homeCurrency ?? "USD";

	const { getDefaultRate, isLoading: isRateLoading } = useExchangeRates({
		currency: watchedCurrency,
		enabled: watchedCurrency !== homeCurrency && !!watchedAmount,
		preferFavorites: true,
	});

	const activeRate = getDefaultRate();

	const onSubmit = async (data: RecurringFormData) => {
		if (templateId) {
			await updateMutation.mutateAsync({
				id: templateId,
				expectedUpdatedAt: edit.stamp,
				...data,
				categoryId: data.categoryId || null,
				paymentSource: data.paymentSource || null,
			});
		} else {
			await createMutation.mutateAsync({
				...data,
				categoryId: data.categoryId || undefined,
				paymentSource: data.paymentSource || undefined,
			});
		}
	};

	// The sheet closes itself after a good save; an invalid form keeps it open.
	const submitSheet = async () => {
		let saved = false;
		edit.sending();
		try {
			await handleSubmit(async (data) => {
				await onSubmit(data);
				saved = true;
			})();
		} catch (error) {
			edit.failed(isUnanswered(error));
			if (isStale(error)) void refetch();
			return false;
		}
		if (!saved) edit.failed(false);
		return saved;
	};

	return (
		<Sheet
			description={
				templateId
					? t("editSubscriptionDescription")
					: t("newSubscriptionDescription")
			}
			onOpenChange={(next) => !next && onClose()}
			onSubmit={submitSheet}
			open={open}
			submitLabel={
				templateId ? t("updateSubscription") : t("createSubscription")
			}
			title={templateId ? t("editSubscription") : t("newSubscription")}
		>
			<div className="space-y-4">
				{edit.moved ? <MovedRecurring {...edit.moved} /> : null}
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
