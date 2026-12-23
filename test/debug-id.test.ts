import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
// @ts-expect-error: a plain JS module that runs in the build of the app.
import { withOodleMetroConfig } from '../metro/index.js';
import { bundleDebugId } from '../src/core/debug-id';

// The Debug ID goes from the Metro plugin to the bundle, from there to the
// errors (src/core/debug-id.ts) and to the source map (oodle-rum-upload).
// The first part runs the real Metro.

const REPO = path.resolve(__dirname, '..');
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const MARKED = /oodle-debug-id:([0-9a-f-]{36})/g;
const G = globalThis as { __OODLE_DEBUG_ID__?: unknown };

const dirs: string[] = [];
function tempDir() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'oodle-debug-id-')));
  dirs.push(dir);
  return dir;
}
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const idsOf = (code: string) => [...code.matchAll(MARKED)].map((m) => m[1]);

describe('the Debug ID of the bundle that runs', () => {
  afterEach(() => delete G.__OODLE_DEBUG_ID__);

  it('is the ID with the marker, and nothing else', () => {
    expect(bundleDebugId()).toBe('');
    G.__OODLE_DEBUG_ID__ = `oodle-debug-id:${ID}`;
    expect(bundleDebugId()).toBe(ID);
    for (const bad of [ID, 'oodle-debug-id:x', `oodle-debug-id:${ID}0`, 7, null, {}, () => ID]) {
      G.__OODLE_DEBUG_ID__ = bad;
      expect(bundleDebugId()).toBe('');
    }
  });
});

describe('withOodleMetroConfig', () => {
  // Metro is below React Native's packages here, as pnpm installs it.
  const cli = createRequire(
    createRequire(createRequire(path.join(REPO, 'package.json')).resolve('react-native/package.json')).resolve(
      '@react-native/community-cli-plugin/package.json',
    ),
  );
  const Metro = cli('metro');
  const metroRequire = createRequire(cli.resolve('metro/package.json'));

  const CART = "exports.pay = function pay() {\n  throw new Error('boom');\n};\n";

  function project(cart = CART) {
    const root = tempDir();
    symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
    writeFileSync(path.join(root, 'package.json'), '{"name":"app"}');
    writeFileSync(path.join(root, 'index.js'), "globalThis.result = require('./cart').pay;\n");
    writeFileSync(path.join(root, 'cart.js'), cart);
    return root;
  }

  async function build(root: string, wrap: (c: any) => any = withOodleMetroConfig, options: any = {}) {
    const base = await Metro.loadConfig({ projectRoot: root, cwd: root, config: undefined }, {});
    const config = wrap({
      ...base,
      projectRoot: root,
      watchFolders: [root],
      cacheStores: [],
      maxWorkers: 1,
      reporter: { update() {} },
      transformer: {
        ...base.transformer,
        asyncRequireModulePath: metroRequire.resolve('metro-runtime/src/modules/asyncRequire'),
      },
    });
    const { code, map } = await Metro.runBuild(await config, {
      entry: 'index.js',
      platform: 'android',
      dev: false,
      minify: false,
      sourceMap: true,
      output: {
        build: (server: any, o: any) => server.build({ ...o, inlineSourceMap: false, runModule: true }),
        save: async () => {},
      },
      ...options,
    });
    return { code: code as string, map: map as string };
  }

  it('puts one ID in the bundle, and moves nothing in the source map', async () => {
    const root = project();
    const plain = await build(root, (c) => c);
    const marked = await build(root);
    expect(idsOf(plain.code)).toEqual([]);
    expect(idsOf(marked.code)).toHaveLength(1);
    expect(marked.map).toBe(plain.map);
    const snippet = `var __OODLE_DEBUG_ID__="oodle-debug-id:${idsOf(marked.code)[0]}";`;
    expect(marked.code).toBe(snippet + plain.code);

    // The bundle still runs, and gives the SDK its ID.
    const context = vm.createContext({});
    vm.runInContext(marked.code, context);
    expect(context.__OODLE_DEBUG_ID__).toBe(`oodle-debug-id:${idsOf(marked.code)[0]}`);
    expect(context.result).toThrow('boom');
  });

  it('gives the same code the same ID in each folder, and a change another one', async () => {
    const [a, b, comment, ios] = [
      await build(project()),
      await build(project()),
      // The same code with other line numbers has another source map.
      await build(project(`// a comment\n${CART}`)),
      await build(project(), withOodleMetroConfig, { platform: 'ios' }),
    ].map((r) => idsOf(r.code)[0]);
    expect(b).toBe(a);
    expect(new Set([a, comment, ios]).size).toBe(3);
  });

  it('works around the serializer of another plugin, and only one time', async () => {
    const root = project();
    const seen: string[] = [];
    const other = (config: any) => {
      const next = withOodleMetroConfig(config).serializer.customSerializer;
      const customSerializer = async (...args: any[]) => {
        const code = await next(...args);
        seen.push(code);
        return { code: `${code}\n// other`, map: '{"version":3}' };
      };
      return withOodleMetroConfig({ ...config, serializer: { ...config.serializer, customSerializer } });
    };
    const { code, map } = await build(root, other);
    expect(seen).toHaveLength(1);
    expect(code.endsWith('// other')).toBe(true);
    expect(map).toBe('{"version":3}');
    expect(idsOf(code)).toHaveLength(1);
  });

  it('leaves development bundles as they are, and takes a promise of a configuration', async () => {
    const root = project();
    const dev = await build(root, (c) => withOodleMetroConfig(Promise.resolve(c)), { dev: true });
    expect(idsOf(dev.code)).toEqual([]);
    const release = await build(root, (c) => withOodleMetroConfig(Promise.resolve(c)));
    expect(idsOf(release.code)).toHaveLength(1);
  });

  it("finds Metro below React Native's packages, and without Metro leaves the configuration", () => {
    // A process of its own: pnpm runs the tests with a NODE_PATH, by which
    // Metro is found from each folder.
    const serializerIn = (projectRoot: string) => {
      const script = `
        const { withOodleMetroConfig } = require(${JSON.stringify(path.join(REPO, 'metro'))});
        const config = { projectRoot: ${JSON.stringify(projectRoot)}, serializer: {} };
        const out = withOodleMetroConfig(config);
        console.log(out === config, typeof out.serializer.customSerializer);`;
      const { NODE_PATH: _, ...env } = process.env;
      const r = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
      return { out: r.stdout.trim(), warned: r.stderr.includes('[Oodle RUM]') };
    };
    expect(serializerIn(REPO)).toEqual({ out: 'true function', warned: false });
    expect(serializerIn(tempDir())).toEqual({ out: 'true undefined', warned: true });
  });

  it('never stops the build', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Modules of an unknown form go to the next serializer unchanged.
      const next = vi.fn(() => 'code');
      const { serializer } = withOodleMetroConfig({ projectRoot: '/', serializer: { customSerializer: next } });
      for (const pre of [[], [{}], [{ output: [{ type: 'js/script/virtual', data: { code: 'x', map: [1] } }] }], [null]]) {
        expect(serializer.customSerializer('i.js', pre, { dependencies: new Map() }, { dev: false })).toBe('code');
        expect(next).toHaveBeenLastCalledWith('i.js', pre, expect.anything(), expect.anything());
      }
    } finally {
      warn.mockRestore();
    }
  });
});

describe('oodle-rum-upload', () => {
  let server: Server;
  let forms: FormData[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      const body = req as unknown as ReadableStream;
      void new Request('http://x', { method: 'POST', headers: req.headers as any, body, duplex: 'half' } as any)
        .formData()
        .then((f) => {
          forms.push(f);
          res.end('{}');
        });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  });
  afterAll(() => server.close());

  /** Uploads, and gives the map and the form that the collector got. */
  async function upload(args: string[], env: Record<string, string> = {}) {
    forms = [];
    const out = await new Promise<{ code: number; text: string }>((done) =>
      execFile(
        process.execPath,
        [path.join(REPO, 'bin/oodle-rum-upload.mjs'), '--service', 'app', '--version', '1.0', ...args],
        {
          env: {
            ...process.env,
            OODLE_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
            OODLE_INSTANCE: 'inst',
            OODLE_API_KEY: 'key',
            ...env,
          },
        },
        (error, stdout, stderr) => done({ code: error ? Number(error.code) : 0, text: stdout + stderr }),
      ),
    );
    const file = forms[0]?.get('file') as File | undefined;
    return { ...out, name: file?.name, url: forms[0]?.get('minified_url'), map: file && JSON.parse(await file.text()) };
  }

  /** A build folder: the source map, and the bundle as bytecode with the ID in it. */
  function files(mapPath: string, bundlePath: string | null, map: object = {}) {
    const root = tempDir();
    for (const p of [mapPath, bundlePath]) if (p) mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, mapPath), JSON.stringify({ version: 3, sources: [], names: [], mappings: '', ...map }));
    if (bundlePath) {
      const bytes = [Buffer.from([0xc6, 0x1f, 0xbc, 0x03, 0xff]), Buffer.from(`a_oodle-debug-id:${ID}render`), Buffer.from([0x80])];
      writeFileSync(path.join(root, bundlePath), Buffer.concat(bytes));
    }
    return { root, map: path.join(root, mapPath), bundle: bundlePath ? path.join(root, bundlePath) : '' };
  }

  it('takes the ID from the bundle at the path that it is given', async () => {
    // Expo writes an ID of its own in the map. The SDK does not send that one.
    const f = files('x/index-1.hbc.map', 'out/index-1.hbc', { debugId: 'e8c41272-a943-4fe0-911b-0dcce672e6bb' });
    const r = await upload(['--sourcemap', f.map, '--bundle', f.bundle]);
    expect(r.map).toMatchObject({ debugId: ID, file: 'index-1.hbc' });
    expect(r).toMatchObject({ code: 0, name: 'index-1.hbc.map', url: 'index-1.hbc' });
    expect(r.text).toContain(ID);
  });

  it('finds the bundle next to the map, and in the folders of Gradle and Xcode', async () => {
    const beside = files('dist/index-1.hbc.map', 'dist/index-1.hbc');
    expect((await upload(['--sourcemap', beside.map, '--bundle', 'main.jsbundle'])).map).toMatchObject({
      debugId: ID,
      file: 'main.jsbundle',
    });
    const gradle = files(
      'app/build/generated/sourcemaps/react/release/index.android.bundle.map',
      'app/build/generated/assets/react/release/index.android.bundle',
    );
    expect((await upload(['--sourcemap', gradle.map, '--bundle', 'index.android.bundle'])).map.debugId).toBe(ID);
    const xcode = files('derived/main.jsbundle.map', 'products/Shop.app/main.jsbundle');
    const env = {
      CONFIGURATION_BUILD_DIR: path.join(xcode.root, 'products'),
      UNLOCALIZED_RESOURCES_FOLDER_PATH: 'Shop.app',
    };
    expect((await upload(['--sourcemap', xcode.map, '--bundle', 'main.jsbundle'], env)).map.debugId).toBe(ID);
  });

  it("sends no other tool's ID when the bundle has none", async () => {
    const f = files('main.jsbundle.map', null, { debugId: 'e8c41272-a943-4fe0-911b-0dcce672e6bb' });
    const r = await upload(['--sourcemap', f.map, '--bundle', 'main.jsbundle']);
    expect(r.code).toBe(0);
    expect(r.map).not.toHaveProperty('debugId');
    expect(r.text).toContain('No Debug ID');
  });

  it('takes an ID as an option, and refuses one that is not a UUID', async () => {
    const f = files('main.jsbundle.map', null);
    const args = ['--sourcemap', f.map, '--bundle', 'main.jsbundle', '--debug-id'];
    expect((await upload([...args, ID.toUpperCase()])).map.debugId).toBe(ID);
    const bad = await upload([...args, 'x']);
    expect(bad.code).toBe(2);
    expect(bad.map).toBeUndefined();
  });
});

it('the package has the plugin', () => {
  expect(JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')).files).toContain('metro');
});
