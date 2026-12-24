import { createElement } from "react";
import {
	ServerConnectionProvider,
	useServerConnection,
} from "./server-connection";

const { act, create } = require("react-test-renderer");

const mockClear = jest.fn(async () => {});
const mockForgetPlain = jest.fn(async () => {});
let mockSaved: string | null = null;
jest.mock("@/data/sqlite-store", () => ({
	createSqliteStore: () => ({ get: async () => "x" }),
	forgetPlainStore: () => mockForgetPlain(),
}));
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({ clear: () => mockClear() }),
}));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => mockSaved,
		setItemAsync: async () => undefined,
		deleteItemAsync: async () => undefined,
	},
}));

let value: ReturnType<typeof useServerConnection>;
function Probe() {
	value = useServerConnection();
	return null;
}
async function open(saved: string | null) {
	mockSaved = saved;
	mockClear.mockClear();
	await act(async () => {
		create(createElement(ServerConnectionProvider, null, createElement(Probe)));
	});
}

describe("the error log when a server is connected", () => {
	// A restored backup reports its lost changes before any server is connected.
	it("keeps what the phone recorded with no server", async () => {
		await open(null);
		await act(async () => value.connect("https://a.example"));
		expect(value.connection.status).toBe("connected");
		expect(mockClear).not.toHaveBeenCalled();
	});

	it("drops what was recorded against another server", async () => {
		await open("https://a.example");
		await act(async () => value.connect("https://b.example"));
		expect(mockClear).toHaveBeenCalledTimes(1);
	});
});

describe("changing the server", () => {
	it("removes the file an earlier build kept, and goes on when it cannot", async () => {
		await open("https://a.example");
		expect(mockForgetPlain).not.toHaveBeenCalled();
		mockForgetPlain.mockRejectedValueOnce(new Error("in use"));
		await act(async () => value.disconnect());
		expect(mockForgetPlain).toHaveBeenCalledTimes(1);
		expect(value.connection.status).toBe("none");
	});
});
