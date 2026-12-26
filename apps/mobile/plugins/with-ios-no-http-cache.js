// iOS keeps HTTP exchanges in Library/Caches/<app>/Cache.db, request and
// answer, unless the server forbids it: a sign-in with its secret and the
// session token stayed there after signing out. The app keeps what it reads in
// its own cache, so no HTTP exchange is written to disk at all, and what an
// earlier build wrote is removed at launch. Set before React Native starts,
// since a URL session takes the shared cache when it is made.

const { withAppDelegate } = require("expo/config-plugins");

const MARKER = "diskCapacity: 0";
const ANCHOR = /^([ \t]*)let delegate = ReactNativeDelegate\(\)$/m;

function keepNoHttpOnDisk(contents) {
	if (contents.includes(MARKER)) return contents;
	if (!ANCHOR.test(contents)) {
		throw new Error("AppDelegate has no place for the URL cache");
	}
	return contents.replace(
		ANCHOR,
		(line, indent) =>
			`${indent}URLCache.shared.removeAllCachedResponses()\n` +
			`${indent}URLCache.shared = URLCache(memoryCapacity: 4 << 20, ${MARKER})\n` +
			line,
	);
}

function withIosNoHttpCache(config) {
	return withAppDelegate(config, (mod) => {
		if (mod.modResults.language !== "swift") {
			throw new Error("Expected a Swift AppDelegate");
		}
		mod.modResults.contents = keepNoHttpOnDisk(mod.modResults.contents);
		return mod;
	});
}

module.exports = withIosNoHttpCache;
module.exports.keepNoHttpOnDisk = keepNoHttpOnDisk;
