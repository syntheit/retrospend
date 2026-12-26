import { Stack } from "expo-router";
import { useState } from "react";
import { Platform } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { newClientId } from "@/data/ids";
import { PartialNote } from "@/features/read/PartialNote";
import { AddButton } from "@/ui/AddButton";
import { menuOf } from "@/ui/actionRegistry";
import { EmptyState } from "@/ui/EmptyState";
import { CategoryTile, ListGroup, ListRow, StaleNote } from "@/ui/List";
import { RowMenu } from "@/ui/RowMenu";
import { Screen } from "@/ui/Screen";
import { SkeletonRows } from "@/ui/Skeleton";
import { StatusText } from "@/ui/StatusText";
import { useToast } from "@/ui/Toast";
import { TopBarAction } from "@/ui/TopBarAction";
import { SettingsPage } from "../parts";
import { useCategories } from "../useSettings";
import { CategorySheet } from "./CategorySheet";
import { CATEGORY_ACTIONS, categoryActionsOf } from "./categoryActions";
import { writeCategoryOnDevice } from "./deviceCategories";
import { useDeviceCategories } from "./deviceList";
import { type Category, seenOf } from "./source";
import { useCategoryDevice, useCategoryEnd } from "./useCategoryDevice";

/**
 * The categories list: each with its tile, its name and how many expenses
 * use it, then "Not counted in spending" when it is left out of totals. Tap
 * one to rename, recolor or change its icon; a long press opens its menu, which
 * also switches whether it counts in spending (with Undo). The plus in the bar adds one. Deleting and
 * merging are on the web.
 *
 * Under the dev flag, when the server takes category writes from the phone, the
 * switch is booked on the device and queued like a sheet's Save (it names
 * `excludeByDefault` alone, based on the version the list showed), and its Undo
 * is the outbox's. With either missing it writes online as ever.
 */
export function CategoriesScreen() {
	const t = useTranslations("mobile.settings.categories");
	const ts = useTranslations("mobile.status");
	const tc = useTranslations("mobile.common");
	const tr = useTranslations("mobile.recurring.device");
	const { state, reload } = useCategories();
	const { api } = useSession();
	const device = useCategoryDevice(true);
	const all = useDeviceCategories(
		state.status === "ready" ? state.data : null,
		device,
		reload,
	);
	const end = useCategoryEnd();
	const toast = useToast();
	const [editing, setEditing] = useState<Category | null>(null);
	const [open, setOpen] = useState(false);

	const show = (category: Category | null) => {
		setEditing(category);
		setOpen(true);
	};
	// Whether the category counts in spending, switched from its menu. The
	// toast carries Undo, which puts the old setting back.
	async function setCounted(category: Category, counted: boolean) {
		if (!api) return;
		if (device) {
			try {
				const answer = await writeCategoryOnDevice({
					device,
					id: category.id,
					// The switch names the flag alone: a name sent would move the version.
					changes: { excludeByDefault: !counted },
					opened: seenOf(category),
					title: category.name,
				});
				if (answer.settled === "refused") {
					toast.show({
						message:
							answer.reason === "sync_first"
								? tr("unreadable", { title: category.name })
								: t("saveError"),
					});
					return;
				}
				if (answer.settled !== "online") {
					end(answer, {
						device,
						title: category.name,
						message: t("saved", { name: category.name }),
						onChanged: () => void reload(),
					});
					return;
				}
			} catch {
				toast.show({ message: t("saveError") });
				return;
			}
		}
		const write = (excludeByDefault: boolean) =>
			api.categories.update(
				{ id: category.id, excludeByDefault },
				{ context: { idempotencyKey: newClientId() } },
			);
		try {
			await write(!counted);
			void reload();
			toast.show({
				message: t("saved", { name: category.name }),
				undo: {
					label: tc("undo"),
					onUndo: async () => {
						await write(category.excludeByDefault);
						void reload();
						return false;
					},
				},
			});
		} catch {
			toast.show({ message: t("saveError") });
		}
	}

	// The plus is the bar's: the system glass plus on iOS, the plus icon on Android.
	const add = (
		<Stack.Screen
			options={{
				headerRight: () =>
					Platform.OS === "ios" ? (
						<AddButton label={t("addTitle")} onPress={() => show(null)} />
					) : (
						<TopBarAction
							icon="Plus"
							id="add"
							label={t("addTitle")}
							onPress={() => show(null)}
						/>
					),
			}}
		/>
	);

	if (state.status !== "ready" || !all) {
		return (
			<Screen>
				<PartialNote />
				{state.status === "error" ? (
					<EmptyState
						actionLabel={tc("retry")}
						detail={t("errorDetail")}
						onAction={() => void reload()}
						title={t("error")}
					/>
				) : (
					<SkeletonRows />
				)}
			</Screen>
		);
	}
	return (
		<>
			{add}
			<SettingsPage>
				<StaleNote since={state.staleSince} />
				<PartialNote />
				<ListGroup>
					{all.map((category) => {
						const count = t("count", { count: category.expenseCount });
						return (
							<RowMenu
								items={menuOf(
									categoryActionsOf(),
									CATEGORY_ACTIONS,
									{
										rename: t("menu.rename"),
										icon: t("menu.iconColor"),
										count: category.excludeByDefault
											? t("menu.count")
											: t("menu.uncount"),
									},
									{
										rename: () => show(category),
										icon: () => show(category),
										count: () =>
											void setCounted(category, category.excludeByDefault),
									},
								)}
								key={category.id}
								onPress={() => show(category)}
								title={category.name}
							>
								<ListRow
									accessibilityLabel={`${category.name}, ${count}`}
									lead={<CategoryTile category={category} />}
									sub={
										category.excludeByDefault ? (
											<StatusText
												label={`${count} · ${ts("notCounted")}`}
												size="sm"
												tone="muted"
											/>
										) : (
											count
										)
									}
									title={category.name}
								/>
							</RowMenu>
						);
					})}
				</ListGroup>
			</SettingsPage>
			<CategorySheet
				all={all}
				category={editing}
				onClose={() => setOpen(false)}
				onDone={() => void reload()}
				visible={open}
			/>
		</>
	);
}
