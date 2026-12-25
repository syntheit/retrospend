import { undoSaved } from "@/features/entry/queue";
import { failureOf } from "@/lib/failure";
import { undoTemplateCreate } from "./deviceTemplate";

jest.mock("@/features/entry/queue", () => ({
	...jest.requireActual("@/features/entry/queue"),
	undoSaved: jest.fn(),
}));
jest.mock("@/data/transport", () => ({ transportFor: () => ({}) }));

// The toast of a new template words its failed Undo by what is thrown here.
it.each([
	["busy", "busy"],
	["failed", "error"],
] as const)(
	"an undo that ended %s is thrown as %s",
	async (result, failure) => {
		jest.mocked(undoSaved).mockResolvedValueOnce(result);
		const thrown = await undoTemplateCreate({} as never, "c").catch((e) => e);
		expect(failureOf(thrown)).toBe(failure);
	},
);
