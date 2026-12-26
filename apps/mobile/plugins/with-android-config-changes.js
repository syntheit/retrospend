// A change of font size, display size or bold text made Android replace the
// activity: the open screen and sheet were lost, and the app could end while
// expo-router's global router moved between the two roots. The activity now
// stays and takes the change itself. React Native 0.88 lays out again for a
// new font scale or density and tells JS the new window (font scale on
// resume). Bold text reaches only text laid out after the change.

const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

const CHANGES = ["fontScale", "density", "fontWeightAdjustment"];
const ATTRIBUTE = "android:configChanges";

function keepActivity(manifest) {
	const activity = AndroidConfig.Manifest.getMainActivityOrThrow(manifest);
	const kept = (activity.$[ATTRIBUTE] ?? "").split("|").filter(Boolean);
	activity.$[ATTRIBUTE] = [...new Set([...kept, ...CHANGES])].join("|");
	return manifest;
}

function withAndroidConfigChanges(config) {
	return withAndroidManifest(config, (mod) => {
		mod.modResults = keepActivity(mod.modResults);
		return mod;
	});
}

module.exports = withAndroidConfigChanges;
module.exports.keepActivity = keepActivity;
