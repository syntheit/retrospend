/**
 * @jest-environment node
 */
import config from "../app.config";

const { keepActivity } = require("../plugins/with-android-config-changes");

const manifest = () => ({
	manifest: {
		application: [
			{
				$: { "android:name": ".MainApplication" },
				activity: [
					{
						$: {
							"android:name": ".MainActivity",
							"android:configChanges": "keyboard|uiMode",
						},
					},
				],
			},
		],
	},
});

describe("android config changes plugin", () => {
	it("is registered", () => {
		expect(config.plugins).toContain("./plugins/with-android-config-changes");
	});

	it("keeps the activity through a font size, display size or bold text change", () => {
		const once = keepActivity(manifest());
		const twice = keepActivity(once);
		expect(
			twice.manifest.application[0]?.activity[0]?.$["android:configChanges"],
		).toBe("keyboard|uiMode|fontScale|density|fontWeightAdjustment");
	});
});
