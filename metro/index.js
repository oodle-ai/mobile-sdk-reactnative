// The Metro plugin of the SDK. It gives each release bundle a Debug ID.
//
// An app that gets its JavaScript over the air runs many bundles with one
// version and build number. The ID names the bundle: the SDK sends it with
// each error (error_debug_id), and oodle-rum-upload finds it in the bundle
// and writes it into the source map. The collector then uses the map of
// the bundle that the error came from.
//
// This file runs in Node, in the build of the app. A failure here must not
// stop that build: the plugin then warns, and the bundle has no ID.
'use strict';

const { createHash } = require('crypto');
const { createRequire } = require('module');
const path = require('path');

// src/core/debug-id.ts and bin/oodle-rum-upload.mjs read these.
const GLOBAL_NAME = '__OODLE_DEBUG_ID__';
const MARKER = 'oodle-debug-id:';

const warned = new Set();
function warn(message) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[Oodle RUM] ${message}`);
}

/** A UUID (version 4 form) made from a hash, so one bundle always has one ID. */
function uuidOf(hash) {
  const h = hash.digest('hex');
  const variant = '89ab'[parseInt(h[16], 16) % 4];
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The Debug ID of a bundle: a hash of the source and the code of its
 * modules, in order. A change of a comment gives the same code but other
 * line numbers, so the source is in it too. The paths of the modules are
 * not, as they differ between the computers that build one release.
 */
function debugIdOf(preModules, graph) {
  const hash = createHash('sha256');
  const { platform, minify, unstable_transformProfile: profile } = graph.transformOptions || {};
  hash.update(JSON.stringify([platform, minify, profile]));
  const add = (data) => {
    hash.update(`\0${data.length}\0`);
    hash.update(data);
  };
  for (const list of [preModules, graph.dependencies.values()]) {
    for (const module of list) {
      if (typeof module.getSource === 'function') add(module.getSource());
      for (const output of module.output || []) {
        if (output.data && typeof output.data.code === 'string') add(output.data.code);
      }
    }
  }
  return uuidOf(hash);
}

/**
 * The pre-modules with the ID in the first one that Metro made itself (its
 * prelude). Such a module has no source map, and the ID goes on its first
 * line, so no position in the source map moves. Null when there is none.
 */
function withDebugId(preModules, debugId) {
  const snippet = `var ${GLOBAL_NAME}="${MARKER}${debugId}";`;
  const at = preModules.findIndex((m) => {
    const out = m.output && m.output[0];
    return (
      out &&
      out.type === 'js/script/virtual' &&
      typeof out.data.code === 'string' &&
      Array.isArray(out.data.map) &&
      out.data.map.length === 0
    );
  });
  if (at < 0) return null;
  const module = preModules[at];
  const [first, ...rest] = module.output;
  const code = snippet + first.data.code;
  const copy = [...preModules];
  copy[at] = {
    ...module,
    getSource: () => Buffer.from(code),
    output: [{ ...first, data: { ...first.data, code } }, ...rest],
  };
  return copy;
}

/** Loads one of Metro's own files, from the Metro that builds the app. */
function requireMetro(projectRoot, file) {
  const from = (dir) => createRequire(path.join(dir, 'package.json'));
  const dirs = [projectRoot];
  // Package managers that do not hoist keep Metro below React Native's packages.
  for (const chain of [
    ['@react-native/metro-config'],
    ['react-native', '@react-native/community-cli-plugin'],
    ['react-native', '@react-native/metro-config'],
  ]) {
    let dir = projectRoot;
    try {
      for (const name of chain) dir = path.dirname(from(dir).resolve(`${name}/package.json`));
      dirs.push(dir);
    } catch {
      // Not in this app.
    }
  }
  let failure;
  for (const dir of dirs) {
    // Metro 0.83 and later export their files as metro/private/*.
    for (const base of ['metro/private', 'metro/src']) {
      try {
        const loaded = from(dir)(`${base}/${file}`);
        return loaded.default || loaded;
      } catch (e) {
        failure = failure || e;
      }
    }
  }
  throw failure;
}

/** What Metro does when the configuration has no serializer. */
function metroSerializer(projectRoot) {
  const baseJSBundle = requireMetro(projectRoot, 'DeltaBundler/Serializers/baseJSBundle');
  const bundleToString = requireMetro(projectRoot, 'lib/bundleToString');
  // The code alone: Metro then makes the source map itself.
  return (...args) => bundleToString(baseJSBundle(...args)).code;
}

function isRelease(graph, options) {
  const transform = graph.transformOptions || {};
  return (
    !options.dev &&
    !options.modulesOnly &&
    !transform.hot &&
    transform.platform !== 'web' &&
    // Expo: code that runs on a server or in the build, not in the app.
    !['node', 'react-server'].includes(transform.customTransformOptions && transform.customTransformOptions.environment)
  );
}

function wrapSerializer(next) {
  const serializer = (entryPoint, preModules, graph, options, ...rest) => {
    let modules = preModules;
    try {
      // A configuration can come through this function two times.
      const has = preModules.some((m) => m.output?.[0]?.data?.code?.includes?.(MARKER));
      if (!has && isRelease(graph, options)) {
        const marked = withDebugId(preModules, debugIdOf(preModules, graph));
        if (marked) modules = marked;
        else warn('The bundle has no Metro prelude, so it gets no Debug ID.');
      }
    } catch (e) {
      warn(`The bundle gets no Debug ID: ${e && e.message}`);
    }
    return next(entryPoint, modules, graph, options, ...rest);
  };
  // Expo and other plugins keep marks on the serializer function.
  return Object.assign(serializer, next);
}

function apply(config) {
  try {
    const projectRoot = config.projectRoot || process.cwd();
    const next = (config.serializer && config.serializer.customSerializer) || metroSerializer(projectRoot);
    // Expo reads its configuration object again later, so change the
    // serializer in place where the object allows it.
    const customSerializer = wrapSerializer(next);
    if (config.serializer && !Object.isFrozen(config.serializer)) {
      config.serializer.customSerializer = customSerializer;
      return config;
    }
    return { ...config, serializer: { ...config.serializer, customSerializer } };
  } catch (e) {
    warn(`withOodleMetroConfig cannot load Metro, so bundles get no Debug ID: ${e && e.message}`);
    return config;
  }
}

function withOodleMetroConfig(config) {
  return config && typeof config.then === 'function' ? config.then(apply) : apply(config);
}

module.exports = { withOodleMetroConfig };
