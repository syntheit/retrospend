import "../../../test/harness";
import { mount, wait, words } from "../../../test/harness";
import { NotificationsSection } from "./NotificationsSection";
import { ProfileSection } from "./ProfileSection";

// Both pages show what the phone kept when the server does not answer, and say
// of when that is.
const PROFILE = {
	id: "u1",
	name: "Sofia",
	username: "sofia",
	email: "s@example.com",
	avatarUrl: null,
	pendingEmail: null,
};
const answer = (data: object, staleSince: string | null) => ({
	state: { status: "ready", data, stale: !!staleSince, staleSince },
	reload: jest.fn(),
});
let mockAnswers = { profile: {}, notices: {} };
const answerSince = (since: string | null) => {
	mockAnswers = {
		profile: answer(PROFILE, since),
		notices: answer({ preferences: [] }, since),
	};
};
jest.mock("./useSettings", () => ({
	useProfile: () => mockAnswers.profile,
	useNotificationPreferences: () => mockAnswers.notices,
}));
jest.mock("./useAvatar", () => ({
	useAvatar: () => ({ busy: null, pick: jest.fn(), confirmRemove: jest.fn() }),
}));
jest.mock("./BackgroundSheet", () => ({ BackgroundSheet: () => null }));
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({
		connection: { status: "connected", baseUrl: "https://x.test" },
	}),
}));
jest.mock("@/push/PushProvider", () => ({
	usePush: () => ({ supported: false, on: false }),
}));
jest.mock("@/ui/Avatar", () => ({ Avatar: () => null }));
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock("@/ui/Sheet", () => require("../../../test/native").sheetMock);

it.each([
	["Profile", ProfileSection],
	["Notifications", NotificationsSection],
])(
	"%s says since when it is offline, and nothing while it is not",
	async (_name, Section) => {
		answerSince(null);
		expect(words(await mount(<Section />))).not.toContain("Offline since");
		answerSince("2026-10-05T03:00:00.000Z");
		const tree = await mount(<Section />);
		await wait(0);
		expect(words(tree)).toContain("Offline since");
	},
);
