// The change that scripts/ci/create-fixture.sh makes to the Android part of the reference SDK 2.x.
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain JS module of the CI scripts.
import { allowClearText } from '../scripts/ci/allow-reference-v2-clear-text.mjs';

const SETTING =
  '        configBuilder.setBatchProcessingLevel(buildBatchProcessingLevel(configuration.batchProcessingLevel))\n';
const SOURCE = `        val additionalConfig = configuration.additionalConfig?.toMutableMap()\n${SETTING}\n        return configBuilder.build()\n`;

describe('plain HTTP for the reference SDK 2.x on Android', () => {
  it('allows plain HTTP only when the app sets the key, after the last setting', () => {
    const out: string = allowClearText(SOURCE);
    expect(out).toContain(
      `${SETTING}\n        if (additionalConfig?.get("_dd.needsClearTextHttp") == true) {\n` +
        '            com.datadog.android._InternalProxy.allowClearTextHttp(configBuilder)\n        }\n',
    );
    expect(out.indexOf('allowClearTextHttp')).toBeLessThan(out.indexOf('return configBuilder.build()'));
  });

  it('fails when the setting is not there exactly once', () => {
    expect(() => allowClearText('return configBuilder.build()\n')).toThrow(/found it 0 times/);
    expect(() => allowClearText(SOURCE + SETTING)).toThrow(/found it 2 times/);
  });
});
