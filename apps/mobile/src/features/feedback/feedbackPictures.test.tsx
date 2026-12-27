import "../../../test/harness";
import * as ImagePicker from "expo-image-picker";
import { Platform, Pressable } from "react-native";
import { SHEET_LEAVES_MS } from "@/ui/sheetContext";
import { disk, File } from "../../../test/fileSystem";
import {
	act,
	find,
	flush,
	mount,
	pressAsync,
	type,
	world,
} from "../../../test/harness";
import { FeedbackProvider, useFeedback } from "./FeedbackProvider";

// Send feedback with a picture, from opening the sheet to leaving it: the
// picture arrives with the note, and the phone keeps none.

jest.mock("expo-file-system", () => require("../../../test/fileSystem"));
jest.mock("expo-image-picker", () => ({
	launchImageLibraryAsync: jest.fn(),
	UIImagePickerPreferredAssetRepresentationMode: { Compatible: "compatible" },
}));
jest.mock("react-native-view-shot", () => ({
	captureScreen: async () => {
		require("../../../test/fileSystem").disk.set("tmp/screen.jpg", "figures");
		return "tmp/screen.jpg";
	},
}));
jest.mock("@/ui/Sheet", () => require("../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock(
	"@/ui/Segmented",
	() => require("../../../test/native").segmentedMock,
);
jest.mock("@/ui/SwitchRow", () => ({ SwitchRow: () => null }));
jest.mock("@/auth/server-connection", () => ({
	useServerBaseUrl: () => "https://example.test",
}));
jest.mock("./runtime", () => ({
	appFacts: () => ({}),
	currentScreen: () => mockRoute,
	getErrorLog: () => ({ recent: async () => [], lastStop: async () => null }),
}));

/** The route that is up, as ScreenTracker records it. */
let mockRoute = "/";

function Open() {
	const { open } = useFeedback();
	return (
		<>
			<Pressable accessibilityLabel="open" onPress={() => open()} />
			{/* From the account sheet: it closes, and the page under it is what is left. */}
			<Pressable
				accessibilityLabel="open from a sheet"
				onPress={() => {
					open({ afterSheet: true });
					mockRoute = "/(tabs)/home";
				}}
			/>
		</>
	);
}

/** The library's copy of the picture, as iOS and Android leave it. */
const picks = () =>
	jest
		.mocked(ImagePicker.launchImageLibraryAsync)
		.mockImplementationOnce(async () => {
			disk.set("cache/ImagePicker/photo.jpg", "photo");
			return {
				canceled: false,
				assets: [{ uri: "cache/ImagePicker/photo.jpg", fileSize: 5 }],
			} as unknown as ImagePicker.ImagePickerResult;
		});

const sent: string[] = [];
beforeEach(() => {
	mockRoute = "/";
	disk.clear();
	sent.length = 0;
	// The phone's fetch of a file: it fails where there is none.
	global.fetch = jest.fn(async (uri: string) => {
		const content = new File(uri).textSync();
		return { blob: async () => ({ size: content.length, content }) };
	}) as never;
	jest.replaceProperty(Platform, "OS", "android");
});

it.each([
	["Attach this screen", "figures", "Send"],
	["Attach this screen", "figures", "Cancel"],
	["Choose an image", "photo", "Send"],
	["Choose an image", "photo", "Cancel"],
])("%s: the %s arrive or are dropped on %s", async (attach, content, end) => {
	world.api = {
		platform: { serverInfo: async () => ({ version: "1" }) },
		feedback: {
			submit: async () => ({ id: "f1" }),
			attachScreenshot: async ({ file }: { file: { content: string } }) => {
				sent.push(file.content);
			},
		},
	} as never;
	picks();
	const tree = await mount(
		<FeedbackProvider>
			<Open />
		</FeedbackProvider>,
	);
	await pressAsync(tree, "open");
	await flush();
	const [row] = find(
		tree,
		(p) => p.title === attach && typeof p.onPress === "function",
	);
	const press = (row as NonNullable<typeof row>).props.onPress as () => void;
	await act(async () => press());

	await flush();
	type(tree, "Message", "it broke");
	await pressAsync(tree, end);
	await flush();

	expect(sent).toEqual(end === "Send" ? [content] : []);
	expect([...disk.keys()]).toEqual([]);
});

it("names the screen that is in the picture, not the sheet that left", async () => {
	mockRoute = "/account/settings";
	const submit = jest.fn(async () => ({ id: "f1" }));
	world.api = {
		platform: { serverInfo: async () => ({ version: "1" }) },
		feedback: { submit, attachScreenshot: async () => {} },
	} as never;
	const tree = await mount(
		<FeedbackProvider>
			<Open />
		</FeedbackProvider>,
	);
	await pressAsync(tree, "open from a sheet");
	await act(
		() => new Promise((resolve) => setTimeout(resolve, SHEET_LEAVES_MS + 50)),
	);
	await flush();
	type(tree, "Message", "it broke");
	await pressAsync(tree, "Send");
	await flush();
	expect(submit).toHaveBeenCalledWith(
		expect.objectContaining({ pageUrl: "app:/(tabs)/home" }),
		expect.anything(),
	);
});
