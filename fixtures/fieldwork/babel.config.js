// scripts/ci/create-fixture.sh copies this file into the fixture app.
//
// The reference SDK finds taps through its Babel plugin. Its tracking
// without the plugin is deprecated since its v3.0.0 and recorded no tap in
// the fixture, so the comparison set it up as that SDK tells its users to.
// The plugin wraps the press handlers of Pressable and the Touchables at
// build time, in every launch; with the reference SDK off, a wrapper only
// calls the handler. It names a tap as Oodle does: Pressable ("Orders").
//
// The rum-only setup (src/config.ts) stands for an app without the
// plugin, so its build has none. Its taps are then the ones that the
// reference SDK finds without the plugin: on v3, none.
const { referenceSetup } = require('./src/fixture-env.json');

module.exports = {
  presets: ['module:@react-native/babel-preset'],
  plugins: referenceSetup === 'rum-only' ? [] : ['@datadog/mobile-react-native-babel-plugin'],
};
