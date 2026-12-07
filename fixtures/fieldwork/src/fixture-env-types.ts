/** The credentials of the reference SDK for its own servers. */
export interface ReferenceCredentials {
  applicationId: string;
  clientToken: string;
  site: string;
}

/** What scripts/ci/write-fixture-env.mjs writes into src/fixture-env.ts. */
export interface FixtureEnv {
  provider: 'none' | 'oodle' | 'reference' | 'both';
  autopilot: boolean;
  /** Set for the replay probe: only the reference SDK uses its own servers. */
  referenceProbe: ReferenceCredentials | null;
  /** Set with LIVE=1: both SDKs use their own servers. */
  live: {
    oodle: { instanceId: string; apiKey: string; endpoint: string };
    reference: ReferenceCredentials;
  } | null;
}
