#!/usr/bin/env node
// Uploads the files Oodle needs to turn release stack traces back into
// source locations: the JS source map of the Hermes bundle, and the R8
// mapping of the Android build. Run it after each release build, with the
// same service, version and build that the app sends.
import { readFile } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { parseArgs } from 'node:util';

const USAGE = `Usage:
  oodle-rum-upload --service <name> --version <version> [--build <build>]
                   (--sourcemap <file.map> --bundle <bundle> [--debug-id <uuid>] | --r8-mapping <mapping.txt>)

Connection (flags or environment variables):
  --api-url   OODLE_API_URL    Oodle API URL, for example https://<instance>.api.oodle.ai
  --instance  OODLE_INSTANCE   Oodle instance ID
  --api-key   OODLE_API_KEY    API key that can write RUM settings (not the RUM ingest key)

--bundle is the path of the bundle file or only its name: index.android.bundle
(Android), main.jsbundle (iOS). The Debug ID that the Metro plugin
(@oodle-ai/mobile-sdk-reactnative/metro) put in the bundle is read from the
file. With only a name, the file is looked for next to the source map and in
the build folders of Android and Xcode.`;

function fail(message) {
  console.error(`oodle-rum-upload: ${message}\n\n${USAGE}`);
  process.exit(2);
}

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      'api-url': { type: 'string' },
      instance: { type: 'string' },
      'api-key': { type: 'string' },
      service: { type: 'string' },
      version: { type: 'string' },
      build: { type: 'string' },
      sourcemap: { type: 'string' },
      bundle: { type: 'string' },
      'debug-id': { type: 'string' },
      'r8-mapping': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  }));
} catch (e) {
  fail(e.message);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const apiUrl = (args['api-url'] ?? process.env.OODLE_API_URL ?? '').replace(/\/+$/, '');
const instance = args.instance ?? process.env.OODLE_INSTANCE ?? '';
const apiKey = args['api-key'] ?? process.env.OODLE_API_KEY ?? '';
if (!apiUrl || !instance || !apiKey) fail('--api-url, --instance and --api-key are required');
if (!args.service || !args.version) fail('--service and --version are required');
if (!args.sourcemap === !args['r8-mapping']) fail('give either --sourcemap or --r8-mapping');

async function upload({ kind, fileName, minifiedUrl, data, debugId }) {
  const form = new FormData();
  form.set('service', args.service);
  form.set('version', args.version);
  if (args.build) form.set('build', args.build);
  form.set('kind', kind);
  form.set('minified_url', minifiedUrl);
  form.set('file', new Blob([data]), fileName);
  const url = `${apiUrl}/v1/api/instance/${encodeURIComponent(instance)}/rum/source-maps`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'X-API-KEY': apiKey, 'X-OODLE-INSTANCE': instance },
    body: form,
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`oodle-rum-upload: HTTP ${res.status}: ${text.slice(0, 500)}`);
    process.exit(1);
  }
  const build = args.build ? ` build ${args.build}` : '';
  console.log(`Uploaded ${fileName} (${kind}) for ${args.service} ${args.version}${build}${debugId ? `, Debug ID ${debugId}` : ''}`);
}

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';

/** The files that can be the bundle of the source map. */
function bundleCandidates() {
  const name = basename(args.bundle);
  const android = [`generated${sep}sourcemaps${sep}`, `generated${sep}assets${sep}`];
  const beside = args.sourcemap.replace(/\.map$/, '');
  const env = process.env;
  return [
    args.bundle,
    beside,
    // Gradle: generated/sourcemaps/react/release and generated/assets/react/release.
    beside.replace(android[0], android[1]),
    // An Xcode build phase.
    env.CONFIGURATION_BUILD_DIR &&
      join(env.CONFIGURATION_BUILD_DIR, env.UNLOCALIZED_RESOURCES_FOLDER_PATH ?? '', name),
  ].filter((file) => file && file !== args.sourcemap);
}

/**
 * The Debug ID that the Metro plugin put in the bundle, which can be
 * JavaScript or Hermes bytecode: both hold the text as it is. The ID in a
 * map of Expo is not this one, and Hermes' own maps have none.
 */
async function findDebugId() {
  if (args['debug-id']) {
    const id = args['debug-id'].toLowerCase();
    if (!new RegExp(`^${UUID}$`).test(id)) fail('--debug-id is not a UUID');
    return id;
  }
  let read = '';
  for (const file of bundleCandidates()) {
    let data;
    try {
      data = await readFile(file, 'latin1');
    } catch {
      continue;
    }
    const id = new RegExp(`oodle-debug-id:(${UUID})`).exec(data)?.[1];
    if (id) return id;
    read ||= file;
  }
  console.log(
    `No Debug ID: ${read ? `${read} has none` : 'the bundle file was not found; give its path in --bundle'}. ` +
      'The map is used for its version and build only, which is not enough for updates over the air.',
  );
  return '';
}

if (args.sourcemap) {
  if (!args.bundle) fail('--bundle is required with --sourcemap');
  let map;
  try {
    map = JSON.parse(await readFile(args.sourcemap, 'utf8'));
  } catch (e) {
    fail(`cannot read the source map: ${e.message}`);
  }
  if (map.version !== 3 || typeof map.mappings !== 'string') fail('the file is not a version 3 source map');
  // Stack frames name the bundle file, so the map must name it too.
  const bundle = basename(args.bundle);
  map.file = bundle;
  // The collector stores the map under this ID. Another tool's ID is not
  // the one that the SDK sends, and it would keep the map from being used.
  const debugId = await findDebugId();
  if (debugId) map.debugId = debugId;
  else delete map.debugId;
  await upload({
    kind: 'sourcemap',
    fileName: `${bundle}.map`,
    minifiedUrl: bundle,
    data: JSON.stringify(map),
    debugId,
  });
} else {
  let data;
  try {
    data = await readFile(args['r8-mapping']);
  } catch (e) {
    fail(`cannot read the mapping file: ${e.message}`);
  }
  await upload({ kind: 'r8-mapping', fileName: 'mapping.txt', minifiedUrl: 'mapping.txt', data });
}
