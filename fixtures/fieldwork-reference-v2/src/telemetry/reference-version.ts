// The parts of the v2 API that its first releases do not have.
// scripts/ci/create-fixture.sh copies the file of
// fixtures/fieldwork-reference-v2.0 over this one for a 2.0.x version.
import { DdRum, DdSdkReactNative, type DdSdkReactNativeConfiguration } from '@datadog/mobile-react-native';
import type { User } from '../model';

/** Sends the RUM data to `url`, which can be plain HTTP. */
export function sendRumTo(config: DdSdkReactNativeConfiguration, url: string) {
  config.additionalConfiguration = { '_dd.needsClearTextHttp': true };
  config.customEndpoints = { rum: url };
}

export async function setReferenceUser(user?: User) {
  // v2 has no clearUserInfo: a user with no fields clears it. Its type
  // asks for an id, which would set an empty one in place of none.
  if (user) await DdSdkReactNative.setUserInfo({ id: user.id, name: user.name, extraInfo: { 'business.role': user.role } });
  else await DdSdkReactNative.setUser({} as { id: string });
}

export const addViewLoadingTime = () => DdRum.addViewLoadingTime(false);

export const currentSessionId = () => DdRum.getCurrentSessionId();
