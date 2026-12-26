import { ASK_AGAIN_MS } from "@/lib/useAskAgain";
import { act, renderHook } from "../../../test/harness";
import { useComposerPreview } from "./useComposerPreview";

// The composer's dry run that found the server busy is asked again by itself.
const mockRetry = jest.fn();
jest.mock("./hooks", () => ({
	useEntryPreview: () => ({
		state: { status: "refused", reason: "busy" },
		retry: mockRetry,
	}),
}));
jest.mock("./draft", () => ({
	buildExpenseWrite: () => null,
	buildExpenseUpdate: () => null,
	buildIncomeWrite: () => null,
	buildTransferWrite: () => null,
	knownPeople: () => [],
	splitRows: () => [],
}));

it("asks the composer's busy dry run again", async () => {
	jest.useFakeTimers();
	const form = {
		catalog: { people: [], places: [] },
		editing: false,
		expense: { editing: false },
		income: {},
		transfer: {},
		mode: "expense",
	};
	await renderHook(() => useComposerPreview(form as never));
	await act(async () => void jest.advanceTimersByTime(ASK_AGAIN_MS));
	expect(mockRetry).toHaveBeenCalledTimes(1);
	jest.useRealTimers();
});
