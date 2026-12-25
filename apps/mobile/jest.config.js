const { transform } = require("jest-expo/jest-preset");

/** @type {import('jest').Config} */
module.exports = {
	preset: "jest-expo",
	// oRPC ships only ES modules, as .mjs, which the preset leaves as they are.
	transform: { ...transform, "\\.mjs$": transform["\\.[jt]sx?$"] },
	roots: ["<rootDir>/src", "<rootDir>/test"],
	setupFiles: ["<rootDir>/jest.setup.js"],
	moduleNameMapper: {
		"^@/(.*)$": "<rootDir>/src/$1",
	},
	// The preset's list, plus use-intl and its ES-module dependencies, so the
	// test harness can run the real translator over the real catalog, and oRPC
	// with its own, so the API client can be tested over the real contract, and
	// better-auth with its own, so the sign-in tests run the real auth client.
	transformIgnorePatterns: [
		"/node_modules/(?!(.pnpm|react-native|@react-native|@react-native-community|expo|@expo|@expo-google-fonts|react-navigation|@react-navigation|@sentry/react-native|native-base|standard-navigation|use-intl|intl-messageformat|@formatjs|@orpc|radash|better-auth|@better-auth|@better-fetch|better-call|nanostores|defu))",
		"/node_modules/react-native-reanimated/plugin/",
		"/node_modules/@react-native/babel-preset/",
	],
};
