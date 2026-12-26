import config from "../app.config";

const { keepNoHttpOnDisk } = require("../plugins/with-ios-no-http-cache");

const delegate = `  ) -> Bool {
    let delegate = ReactNativeDelegate()
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }`;

it("takes the disk from the shared URL cache before React Native starts", () => {
	const out: string = keepNoHttpOnDisk(delegate);
	const off = out.indexOf("diskCapacity: 0");
	expect(out.indexOf("removeAllCachedResponses()")).toBeGreaterThan(0);
	expect(off).toBeGreaterThan(out.indexOf("removeAllCachedResponses()"));
	expect(off).toBeLessThan(out.indexOf("ReactNativeDelegate()"));
	expect(keepNoHttpOnDisk(out)).toBe(out);
});

it("fails the build rather than leave the cache on disk", () => {
	expect(() => keepNoHttpOnDisk("class AppDelegate {}")).toThrow();
});

it("is part of the app", () => {
	expect(config.plugins).toContain("./plugins/with-ios-no-http-cache");
});
