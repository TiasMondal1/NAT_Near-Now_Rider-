/**
 * Expo config plugin — pins the Android app theme to light.
 *
 * `userInterfaceStyle: "light"` in app.config.js only reaches Android through
 * expo-system-ui, which this app does not install (prebuild just warns
 * "Install expo-system-ui in your project to enable this feature"). The
 * AppTheme stays Theme.AppCompat.DayNight.NoActionBar, so on a phone in dark
 * mode Alert dialogs and pickers came up dark over the cream screens. Setting
 * the parent to the Light theme fixes that without a new dependency.
 *
 * Expo's edge-to-edge step (withRestoreDefaultTheme) only rewrites a parent
 * containing "EdgeToEdge", so this survives whichever of the two runs last.
 * The keyboard is not covered: it follows the phone's own setting.
 */
const { withAndroidStyles } = require("@expo/config-plugins");

const LIGHT_THEME = "Theme.AppCompat.Light.NoActionBar";

/** Set AppTheme's parent in a parsed styles.xml (exported for scripts/check-theme.mjs). Idempotent. */
function applyLightAppTheme(xml) {
  xml.resources = xml.resources || {};
  const styles = xml.resources.style || [];
  const appTheme = styles.find((s) => s.$?.name === "AppTheme");
  if (appTheme) appTheme.$.parent = LIGHT_THEME;
  else styles.push({ $: { name: "AppTheme", parent: LIGHT_THEME }, item: [] });
  xml.resources.style = styles;
  return xml;
}

module.exports = function withLightAppTheme(config) {
  return withAndroidStyles(config, (mod) => {
    mod.modResults = applyLightAppTheme(mod.modResults);
    return mod;
  });
};
module.exports.applyLightAppTheme = applyLightAppTheme;
module.exports.LIGHT_THEME = LIGHT_THEME;
