// scripts/ci/create-fixture.sh copies this file into the fixture app.
//
// The reference SDK finds taps through its Babel plugin. Its tracking
// without the plugin is deprecated since its v3.0.0 and recorded no tap in
// the fixture, so the comparison set it up as that SDK tells its users to.
// The plugin wraps the press handlers of Pressable and the Touchables at
// build time, in every launch; with the reference SDK off, a wrapper only
// calls the handler. It names a tap as Oodle does: Pressable ("Orders").
module.exports = {
  presets: ['module:@react-native/babel-preset'],
  plugins: ['@datadog/mobile-react-native-babel-plugin'],
};
