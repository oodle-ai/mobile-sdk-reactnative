// scripts/ci/create-expo-fixture.sh copies this file into the fixture app.
// The plugin of the reference SDK is here for the reason that
// fixtures/fieldwork/babel.config.js gives.
module.exports = {
  presets: ['babel-preset-expo'],
  plugins: ['@datadog/mobile-react-native-babel-plugin'],
};
