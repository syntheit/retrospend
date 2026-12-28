import { mount, world } from "../../../../test/harness";
import { type SheetSay, SheetToast } from "./SheetToast";

// A native sheet keeps its body mounted while it is closed, so the body being
// there is no sign that somebody can see its toast.
it("says it in the sheet while that is up, and offers nothing once it is closed", async () => {
	const say: SheetSay = { current: null };
	await mount(
		<SheetToast isUp say={say}>
			{null}
		</SheetToast>,
	);
	say.current?.("Data exported");
	expect(world.sheetToast.show).toHaveBeenCalledWith({
		message: "Data exported",
	});

	const closed: SheetSay = { current: null };
	await mount(
		<SheetToast isUp={false} say={closed}>
			{null}
		</SheetToast>,
	);
	expect(closed.current).toBeNull();
});
