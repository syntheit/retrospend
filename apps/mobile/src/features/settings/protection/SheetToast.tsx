import { type ReactNode, type RefObject, useImperativeHandle } from "react";
import { ToastProvider, useToast } from "@/ui/Toast";

/** Says one sentence in the sheet; null while the sheet is not up. */
export type SheetSay = RefObject<((message: string) => void) | null>;

function Handle({ say, isUp }: { say: SheetSay; isUp: boolean }) {
	const toast = useToast();
	useImperativeHandle<SheetSay["current"], SheetSay["current"]>(
		say,
		() => (isUp ? (message: string) => toast.show({ message }) : null),
		[isUp, toast],
	);
	return null;
}

/**
 * The body of a sheet with a toast of its own, because a sheet covers the
 * app's. `say` is the way to it for what runs outside the body, as a button
 * of the footer does.
 */
export function SheetToast({
	say,
	isUp = true,
	children,
}: {
	say: SheetSay;
	/** False while a sheet that stays mounted is closed. */
	isUp?: boolean;
	children: ReactNode;
}) {
	return (
		<ToastProvider inSheet>
			<Handle isUp={isUp} say={say} />
			{children}
		</ToastProvider>
	);
}
