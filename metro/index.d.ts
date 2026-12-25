/** The parts of a Metro configuration that the plugin reads. */
interface MetroConfigLike {
  projectRoot?: string;
  // Metro's own types differ between its versions, and Expo has its own.
  serializer?: any;
}

/**
 * Gives each release bundle a Debug ID, so that an error gets the source
 * map of the bundle it came from. Use it on the finished configuration,
 * in metro.config.js:
 *
 *     module.exports = withOodleMetroConfig(config);
 */
export function withOodleMetroConfig<T extends MetroConfigLike | Promise<MetroConfigLike>>(config: T): T;
