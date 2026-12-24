// The API of the reference SDK 2.0.x, for the adapter of
// fixtures/fieldwork-reference-v2.
import { DdSdkReactNative, type DdSdkReactNativeConfiguration } from '@datadog/mobile-react-native';
import type { User } from '../model';

/**
 * Sends the RUM data to `url`, which can be plain HTTP. 2.0.x has no
 * setting for this: scripts/ci/add-reference-v2.0-endpoint.mjs makes its
 * native code read this key.
 */
export function sendRumTo(config: DdSdkReactNativeConfiguration, url: string) {
  config.additionalConfig = { ...config.additionalConfig, 'fixture.rum_endpoint': url };
}

export async function setReferenceUser(user?: User) {
  await DdSdkReactNative.setUser(user ? { id: user.id, name: user.name, 'business.role': user.role } : {});
}

// 2.0.x does not have these two.
export const addViewLoadingTime = async () => undefined;

export const currentSessionId = async (): Promise<string | undefined> => undefined;
