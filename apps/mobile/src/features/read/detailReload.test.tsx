import "../../../test/harness";
import { announceEntryChange } from "@/features/entry/events";
import { usePerson } from "@/features/people/usePeople";
import { useProject, useProjectSummary } from "@/features/projects/useProjects";
import { act, flush, renderHook, world } from "../../../test/harness";

// The person and project pages hold money figures and add expenses over
// themselves, so they read again when an entry changes.

jest.mock("expo-router", () => ({
	useFocusEffect: (run: () => void) => require("react").useEffect(run, [run]),
}));
const mockPerson = jest.fn(async () => ({}));
const mockProject = jest.fn(async () => ({}));
const mockSummary = jest.fn(async () => ({}));
jest.mock("@/features/people/source", () => ({
	...jest.requireActual("@/features/people/source"),
	fetchPerson: () => mockPerson,
}));
jest.mock("@/features/projects/source", () => ({
	...jest.requireActual("@/features/projects/source"),
	fetchProject: () => mockProject,
	fetchSummary: () => mockSummary,
}));

it.each([
	["a person", () => usePerson({ type: "guest", id: "g1" }), mockPerson],
	["a project", () => useProject("p1"), mockProject],
	[
		"a project's summary",
		() => useProjectSummary("p1", null, true),
		mockSummary,
	],
])(
	"%s is read again after an entry changes",
	async (_, use: () => unknown, read) => {
		world.api = {} as never;
		await renderHook(use);
		await flush();
		expect(read).toHaveBeenCalledTimes(1);
		await act(async () => announceEntryChange());
		await flush();
		expect(read).toHaveBeenCalledTimes(2);
	},
);
