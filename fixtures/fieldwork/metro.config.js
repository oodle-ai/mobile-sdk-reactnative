// scripts/ci/create-fixture.sh copies this file into the fixture app.
// The plugin gives the release bundle its Debug ID, which each JS error
// then has (error_debug_id): scripts/ci/check-scenarios.mjs checks it.
const { getDefaultConfig } = require('@react-native/metro-config');
const { withOodleMetroConfig } = require('@oodle-ai/mobile-sdk-reactnative/metro');

module.exports = withOodleMetroConfig(getDefaultConfig(__dirname));
