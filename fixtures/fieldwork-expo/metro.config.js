// As in fixtures/fieldwork, with the serializer of Expo.
const { getDefaultConfig } = require('expo/metro-config');
const { withOodleMetroConfig } = require('@oodle-ai/mobile-sdk-reactnative/metro');

module.exports = withOodleMetroConfig(getDefaultConfig(__dirname));
