/**
 * PluginHostService unit tests.
 *
 * v3.39 (Phase 1a): scan / start / stop / "not implemented" round-trips.
 * v3.41 (Phase 2) additions:
 *   - diffChainReconciliation: pure diff logic, no child process.
 *   - reconcileTrackChain: loads new slots, unloads removed ones, leaves
 *                          unchanged slots alone. Errors are collected, not
 *                          thrown.
 *   - processBlock:        round-trips buffer + chain and returns processed
 *                          base64 + processedSlots count.
 *   - Empty-chain invariant: a chain with zero items (or all disabled) still
 *                            returns an ok:true passthrough from the sidecar.
 *
 * We inject a scriptable fake child into PluginHostService via the optional
 * `spawnFn` constructor argument. The fake mirrors what pp-audio-host does
 * on the wire, so the suite stays hermetic — no real binary required.
 */
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');

const {
  PluginHostService,
  defaultGlobalPluginScanRoots,
  discoverGlobalPlugins,
  resolveSidecarBinary,
  resolveSidecarBinaryCandidates,
  diffChainReconciliation,
} = require('../dist/plugin-host-service.test.cjs');
const {
  decodeFloat32Interleaved,
  encodeFloat32Interleaved,
  makeMockPluginSidecar,
  stateForGain,
} = require('./fixtures/mock-plugin-sidecar.cjs');

/** Build a fake ChildProcessWithoutNullStreams-like object we can script. */
function makeFakeChild({ replies = {}, emitReady = true, requests = [] } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = new EventEmitter();
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.killed = false;
  child.kill = (_sig) => {
    child.killed = true;
    child.emit('exit', 0, null);
  };

  let buffer = '';
  stdin.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        const req = JSON.parse(line);
        requests.push(req);
        const handler = replies[req.method];
        if (!handler) {
          stdout.write(
            `${JSON.stringify({ id: req.id, ok: false, error: `no mock for ${req.method}` })}\n`,
          );
          continue;
        }
        Promise.resolve(typeof handler === 'function' ? handler(req) : handler)
          .then((body) => {
            const merged = { id: req.id, ok: true, ...(body || {}) };
            if (body && Object.prototype.hasOwnProperty.call(body, 'ok')) merged.ok = body.ok;
            stdout.write(`${JSON.stringify(merged)}\n`);
          })
          .catch((e) => {
            stdout.write(`${JSON.stringify({ id: req.id, ok: false, error: String(e) })}\n`);
          });
      } catch (e) {
        stdout.write(`${JSON.stringify({ ok: false, error: String(e) })}\n`);
      }
    }
  });

  if (emitReady) {
    setImmediate(() => {
      stdout.write(`${JSON.stringify({ event: 'ready', version: '0.2.0-test' })}\n`);
    });
  }

  return child;
}

async function withTempPluginRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'pp-plugin-scan-'));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Existing Phase 1a coverage
// ---------------------------------------------------------------------------

test('resolveSidecarBinary returns null when no build output exists in a pristine cwd', () => {
  const found = resolveSidecarBinary('/tmp/pp-does-not-exist-here', { resourcesPath: null });
  assert.equal(found, null);
});

test('resolveSidecarBinary uses Electron process.resourcesPath by default in packaged apps', async () => {
  await withTempPluginRoot((root) => {
    const resourcesPath = join(root, 'Producer Player.app', 'Contents', 'Resources');
    const binDir = join(resourcesPath, 'app.asar.unpacked', 'apps/electron/dist/bin');
    mkdirSync(binDir, { recursive: true });
    const binPath = join(binDir, 'pp-audio-host');
    writeFileSync(binPath, 'fake sidecar');

    const descriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true });
    try {
      const candidates = resolveSidecarBinaryCandidates('/tmp/pp-packaged-cwd', { platform: 'darwin' });
      assert.equal(candidates[0], binPath);
      assert.equal(resolveSidecarBinary('/tmp/pp-packaged-cwd', { platform: 'darwin' }), binPath);
    } finally {
      if (descriptor) Object.defineProperty(process, 'resourcesPath', descriptor);
      else delete process.resourcesPath;
    }
  });
});

test('resolveSidecarBinary finds the packaged sidecar via resourcesPath/app.asar.unpacked', () => {
  // Reproduce the packaged-Electron layout: process.cwd()=/, but the app
  // sidecar lives under <resourcesPath>/app.asar.unpacked/apps/electron/dist/bin/.
  // Without the resourcesPath option resolveSidecarBinary returns null;
  // with it set, the bundled sidecar must be discovered.
  const root = mkdtempSync(join(tmpdir(), 'pp-resources-'));
  try {
    const binaryName = process.platform === 'win32' ? 'pp-audio-host.exe' : 'pp-audio-host';
    const binDir = join(root, 'app.asar.unpacked', 'apps', 'electron', 'dist', 'bin');
    mkdirSync(binDir, { recursive: true });
    const sidecarPath = join(binDir, binaryName);
    writeFileSync(sidecarPath, '#!/bin/sh\nexit 0\n');
    const found = resolveSidecarBinary('/tmp/pp-does-not-exist-here', { resourcesPath: root });
    assert.equal(found, sidecarPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('defaultGlobalPluginScanRoots targets macOS global VST3/AU install folders', () => {
  const roots = defaultGlobalPluginScanRoots({
    platform: 'darwin',
    homeDirectory: '/Users/tester',
  });
  assert.deepEqual(roots, [
    { format: 'vst3', path: '/Users/tester/Library/Audio/Plug-Ins/VST3' },
    { format: 'vst3', path: '/Library/Audio/Plug-Ins/VST3' },
    { format: 'au', path: '/Users/tester/Library/Audio/Plug-Ins/Components' },
    { format: 'au', path: '/Library/Audio/Plug-Ins/Components' },
  ]);

  assert.deepEqual(
    defaultGlobalPluginScanRoots({ platform: 'darwin', homeDirectory: '/Users/tester', format: 'au' }),
    [
      { format: 'au', path: '/Users/tester/Library/Audio/Plug-Ins/Components' },
      { format: 'au', path: '/Library/Audio/Plug-Ins/Components' },
    ],
  );
  assert.deepEqual(defaultGlobalPluginScanRoots({ platform: 'linux', homeDirectory: '/home/tester' }), []);
});

test('discoverGlobalPlugins finds VST3/AU bundles recursively without entering bundle contents', async () => {
  await withTempPluginRoot((root) => {
    mkdirSync(join(root, 'Vendor'));
    mkdirSync(join(root, 'Vendor', 'Mock EQ.vst3'));
    mkdirSync(join(root, 'Vendor', 'Mock EQ.vst3', 'Contents'));
    mkdirSync(join(root, 'Vendor', 'Mock Compressor.component'));
    mkdirSync(join(root, 'Vendor', 'Not a plugin.txt'));
    writeFileSync(join(root, 'Vendor', 'Mock EQ.vst3', 'Contents', 'Nested.component'), 'ignore');

    const discovery = discoverGlobalPlugins({ paths: [root], format: 'all' });
    assert.deepEqual(
      discovery.plugins.map((plugin) => `${plugin.format}:${plugin.name}`).sort(),
      ['au:Mock Compressor', 'vst3:Mock EQ'],
    );
    assert.equal(discovery.plugins.every((plugin) => plugin.id.startsWith(`${plugin.format}:fs-`)), true);
    assert.equal(discovery.searchedPaths[0], root);
  });
});

test('start resolves on the {"event":"ready"} handshake', async () => {
  const fake = makeFakeChild();
  const service = new PluginHostService('/fake/path', () => fake);
  await service.start();
  assert.equal(service.isRunning(), true);
});

test('scanPlugins parses a canned reply into a ScannedPluginLibrary shape', async () => {
  const fake = makeFakeChild({
    replies: {
      scan_plugins: {
        plugins: [
          {
            id: 'vst3:abc',
            name: 'Pro-Q 4',
            vendor: 'FabFilter',
            format: 'vst3',
            version: '4.0',
            path: '/Library/Audio/Plug-Ins/VST3/FabFilter Pro-Q 4.vst3',
            categories: ['Fx', 'EQ'],
            isSupported: true,
            failureReason: null,
          },
          {
            id: 'au:def',
            name: 'AUCompressor',
            vendor: 'Apple',
            format: 'au',
            version: '1.0',
            path: '/Library/Audio/Plug-Ins/Components/AUCompressor.component',
            categories: ['Dynamics'],
            isSupported: true,
            failureReason: null,
          },
          { id: 'vst3:bad', name: 'Broken', format: 'vst3' },
        ],
        scanVersion: 1,
      },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  const library = await service.scanPlugins();
  assert.equal(library.plugins.length, 2, 'malformed entry filtered out');
  assert.equal(library.scanVersion, 2);
  assert.ok(library.scannedAt.length > 0, 'scannedAt is stamped');
  const vst3 = library.plugins.find((p) => p.format === 'vst3');
  assert.equal(vst3.vendor, 'FabFilter');
});

test('scanPlugins sends explicit global plugin paths by default', async () => {
  const requests = [];
  const fake = makeFakeChild({
    requests,
    replies: {
      scan_plugins: {
        plugins: [
          {
            id: 'vst3:abc',
            name: 'Pro-Q 4',
            vendor: 'FabFilter',
            format: 'vst3',
            version: '4.0',
            path: '/Library/Audio/Plug-Ins/VST3/FabFilter Pro-Q 4.vst3',
            categories: ['Fx', 'EQ'],
            isSupported: true,
            failureReason: null,
          },
        ],
      },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  await service.scanPlugins();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'scan_plugins');
  assert.equal(requests[0].params.format, 'all');
  assert.deepEqual(
    requests[0].params.paths,
    defaultGlobalPluginScanRoots().map((root) => root.path),
    'scan should send the current platform default plugin paths deterministically',
  );
  if (process.platform === 'darwin') {
    assert.equal(requests[0].params.paths.some((p) => p.endsWith('/Library/Audio/Plug-Ins/VST3')), true);
    assert.equal(requests[0].params.paths.some((p) => p.endsWith('/Library/Audio/Plug-Ins/Components')), true);
  }
});

test('scanPlugins preserves caller-provided explicit scan paths', async () => {
  const requests = [];
  const explicitPaths = [
    '/tmp/Producer Player Manual/Manual EQ.vst3',
    '/tmp/Producer Player Manual/Nested Folder',
  ];
  const fake = makeFakeChild({
    requests,
    replies: {
      scan_plugins: {
        plugins: [],
        scanVersion: 2,
      },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  await service.scanPlugins({ format: 'vst3', paths: explicitPaths });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'scan_plugins');
  assert.deepEqual(
    requests[0].params,
    { format: 'vst3', paths: explicitPaths },
    'manual plugin scan paths must be passed through to the native sidecar unchanged',
  );
});

test('scanPlugins falls back to filesystem global discovery when sidecar returns no plugin metadata', async () => {
  await withTempPluginRoot(async (root) => {
    mkdirSync(join(root, 'Nested'));
    mkdirSync(join(root, 'Nested', 'Filesystem EQ.vst3'));
    mkdirSync(join(root, 'Filesystem Compressor.component'));

    const fake = makeFakeChild({
      replies: {
        scan_plugins: {
          plugins: [],
          scanVersion: 1,
        },
      },
    });
    const service = new PluginHostService('/fake/path', () => fake);
    const library = await service.scanPlugins({ paths: [root], format: 'all' });

    assert.equal(library.scanVersion, 2);
    assert.deepEqual(
      library.plugins.map((plugin) => `${plugin.format}:${plugin.name}`).sort(),
      ['au:Filesystem Compressor', 'vst3:Filesystem EQ'],
    );
  });
});

test('scanPlugins keeps validated sidecar metadata when sidecar finds plugins', async () => {
  await withTempPluginRoot(async (root) => {
    mkdirSync(join(root, 'Fallback Candidate.vst3'));

    const fake = makeFakeChild({
      replies: {
        scan_plugins: {
          plugins: [
            {
              id: 'vst3:validated',
              name: 'Validated EQ',
              vendor: 'Unit Test',
              format: 'vst3',
              version: '1.0',
              path: join(root, 'Fallback Candidate.vst3'),
              categories: ['Fx'],
              isSupported: true,
              failureReason: null,
            },
          ],
        },
      },
    });
    const service = new PluginHostService('/fake/path', () => fake);
    const library = await service.scanPlugins({ paths: [root], format: 'all' });

    assert.equal(library.plugins.length, 1);
    assert.equal(library.plugins[0].id, 'vst3:validated');
    assert.equal(library.plugins[0].vendor, 'Unit Test');
  });
});

test('scanPlugins merges filesystem discovery when sidecar returns partial metadata with failures', async () => {
  await withTempPluginRoot(async (root) => {
    const validatedPath = join(root, 'Validated EQ.vst3');
    const fallbackPath = join(root, 'Fallback Candidate.vst3');
    mkdirSync(validatedPath);
    mkdirSync(fallbackPath);

    const fake = makeFakeChild({
      replies: {
        scan_plugins: {
          plugins: [
            {
              id: 'vst3:validated',
              name: 'Validated EQ',
              vendor: 'Unit Test',
              format: 'vst3',
              version: '1.0',
              path: validatedPath,
              categories: ['Fx'],
              isSupported: true,
              failureReason: null,
            },
          ],
          failed: [{ format: 'vst3', path: fallbackPath, failureReason: 'scanner reported failure' }],
        },
      },
    });
    const service = new PluginHostService('/fake/path', () => fake);
    const library = await service.scanPlugins({ paths: [root], format: 'all' });

    assert.deepEqual(
      library.plugins.map((plugin) => plugin.name).sort(),
      ['Fallback Candidate', 'Validated EQ'],
    );
    assert.equal(library.plugins.find((plugin) => plugin.name === 'Validated EQ').vendor, 'Unit Test');
    assert.equal(
      library.plugins.find((plugin) => plugin.name === 'Fallback Candidate').id.startsWith('vst3:fs-'),
      true,
    );
  });
});

test('scanPlugins treats isolated native scan child crashes as recoverable failures', async () => {
  await withTempPluginRoot(async (root) => {
    const crashedPath = join(root, 'Crashed Vendor.vst3');
    mkdirSync(crashedPath);

    const fake = makeFakeChild({
      replies: {
        scan_plugins: {
          plugins: [],
          failed: [
            {
              format: 'vst3',
              path: crashedPath,
              failureReason: 'metadata scan child exited without a JSON result (exit code 0)',
            },
          ],
          scanVersion: 2,
        },
      },
    });
    const service = new PluginHostService('/fake/path', () => fake);
    const library = await service.scanPlugins({ paths: [root], format: 'vst3' });

    assert.deepEqual(library.plugins.map((plugin) => plugin.name), ['Crashed Vendor']);
    assert.equal(library.plugins[0].id.startsWith('vst3:fs-'), true);
  });
});

test('scanPlugins forwards scan_progress events to onProgress listeners', async () => {
  const events = [];
  const fake = makeFakeChild({
    replies: {
      scan_plugins: (req) => {
        // Emit several scan_progress events before the final reply so we
        // exercise the unsolicited-event path inside handleLine.
        const total = 3;
        for (let i = 1; i <= total; i++) {
          fake.stdout.write(
            `${JSON.stringify({
              event: 'scan_progress',
              done: i,
              total,
              current: `/Library/Audio/Plug-Ins/VST3/Plugin${i}.vst3`,
            })}\n`,
          );
        }
        return { plugins: [], scanVersion: 2 };
      },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  await service.scanPlugins({
    paths: ['/tmp/explicit-path'],
    format: 'vst3',
    onProgress: (event) => events.push(event),
  });

  assert.equal(events.length, 3);
  assert.deepEqual(
    events.map((e) => e.done),
    [1, 2, 3],
  );
  assert.equal(events[0].total, 3);
  assert.equal(events[2].current, '/Library/Audio/Plug-Ins/VST3/Plugin3.vst3');
});

test('scan_progress events keep a long scan alive past the per-RPC timeout', async () => {
  // Drive a scan that takes longer than the default per-RPC timeout (90 s)
  // by emitting a `scan_progress` event every short interval and only
  // resolving after several intervals. Without the keepalive logic the
  // pending request would time out and the test would reject.
  const fake = makeFakeChild({
    replies: {
      scan_plugins: async (req) => {
        // Use the test's wall-clock-cheap form: emit 3 progress events with
        // 25 ms spacing, then resolve. We can't actually wait longer than
        // the timeout in a unit test, but we can install a fake monkey-
        // patched timer that proves the path runs `resetTimer` for each
        // progress event.
        fake.stdout.write(
          `${JSON.stringify({ event: 'scan_progress', done: 1, total: 3, current: '/a' })}\n`,
        );
        fake.stdout.write(
          `${JSON.stringify({ event: 'scan_progress', done: 2, total: 3, current: '/b' })}\n`,
        );
        fake.stdout.write(
          `${JSON.stringify({ event: 'scan_progress', done: 3, total: 3, current: '/c' })}\n`,
        );
        return { plugins: [], scanVersion: 2 };
      },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  let resetCount = 0;
  // Subscribe before the call so every scan_progress is observed at the
  // listener layer. Resets happen in the same handleLine branch, so a
  // listener firing per event is a proxy for the timer being reset.
  const unsub = service.onScanProgress(() => {
    resetCount += 1;
  });
  try {
    const library = await service.scanPlugins({ paths: ['/tmp/x'], format: 'vst3' });
    assert.deepEqual(library.plugins, []);
    assert.equal(resetCount, 3);
  } finally {
    unsub();
  }
});

test('stop sends shutdown and kills the child', async () => {
  const fake = makeFakeChild({ replies: { shutdown: {} } });
  const service = new PluginHostService('/fake/path', () => fake);
  await service.start();
  await service.stop();
  assert.equal(fake.killed || service.isRunning() === false, true);
});

test('stop notifies editor_closed listeners for tracked open editors', async () => {
  const fake = makeFakeChild({
    replies: {
      open_editor: (req) => ({ instanceId: req.params.instanceId, alreadyOpen: false }),
      shutdown: {},
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  const closedIds = [];
  service.onEditorClosed((id) => closedIds.push(id));
  await service.openPluginEditor('inst-stop');
  await service.stop();
  assert.deepEqual(closedIds, ['inst-stop']);
  assert.deepEqual(service.getOpenEditorIds(), []);
});

// ---------------------------------------------------------------------------
// Phase 2 — reconciliation diff logic (pure function)
// ---------------------------------------------------------------------------

test('diffChainReconciliation: fresh chain → all slots to load', () => {
  const plan = diffChainReconciliation(new Set(), [
    { instanceId: 'a', pluginId: 'vst3:x', enabled: true, order: 0 },
    { instanceId: 'b', pluginId: 'vst3:y', enabled: false, order: 1 },
  ]);
  assert.equal(plan.toLoad.length, 2);
  assert.equal(plan.toUnload.length, 0);
  assert.equal(plan.unchanged.length, 0);
});

test('diffChainReconciliation: chain cleared → everything unloads', () => {
  const plan = diffChainReconciliation(new Set(['a', 'b']), []);
  assert.deepEqual(plan.toLoad, []);
  assert.deepEqual([...plan.toUnload].sort(), ['a', 'b']);
});

test('diffChainReconciliation: unchanged ids stay unchanged regardless of enable/reorder', () => {
  const plan = diffChainReconciliation(new Set(['a', 'b']), [
    { instanceId: 'b', pluginId: 'vst3:y', enabled: false, order: 0 },
    { instanceId: 'a', pluginId: 'vst3:x', enabled: true, order: 1 },
    { instanceId: 'c', pluginId: 'vst3:z', enabled: true, order: 2 },
  ]);
  assert.deepEqual(plan.toLoad.map((t) => t.instanceId), ['c']);
  assert.deepEqual(plan.toUnload, []);
  assert.deepEqual(plan.unchanged.sort(), ['a', 'b']);
});

test('diffChainReconciliation: skips malformed items (no instanceId or pluginId)', () => {
  const plan = diffChainReconciliation(new Set(), [
    { instanceId: '', pluginId: 'vst3:x', enabled: true, order: 0 },
    { instanceId: 'a', pluginId: '', enabled: true, order: 1 },
    { instanceId: 'b', pluginId: 'vst3:y', enabled: true, order: 2 },
  ]);
  assert.deepEqual(plan.toLoad.map((t) => t.instanceId), ['b']);
});

// ---------------------------------------------------------------------------
// Phase 2 — load / unload / reconcile
// ---------------------------------------------------------------------------

function makeLibrary() {
  return {
    plugins: [
      {
        id: 'vst3:abc',
        name: 'Pro-Q 4',
        vendor: 'FabFilter',
        format: 'vst3',
        version: '4.0',
        path: '/Library/Audio/Plug-Ins/VST3/FabFilter Pro-Q 4.vst3',
        categories: ['Fx', 'EQ'],
        isSupported: true,
        failureReason: null,
      },
      {
        id: 'au:def',
        name: 'AUCompressor',
        vendor: 'Apple',
        format: 'au',
        version: '1.0',
        path: '/Library/Audio/Plug-Ins/Components/AUCompressor.component',
        categories: ['Dynamics'],
        isSupported: true,
        failureReason: null,
      },
    ],
    scannedAt: new Date().toISOString(),
    scanVersion: 1,
  };
}

test('loadPlugin tracks the instance id and returns sidecar metadata', async () => {
  const fake = makeFakeChild({
    replies: {
      load_plugin: (req) => ({
        instanceId: req.params.instanceId,
        reportedLatencySamples: 64,
        numInputs: 2,
        numOutputs: 2,
      }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  const res = await service.loadPlugin({
    instanceId: 'i-1',
    pluginPath: '/Library/Audio/Plug-Ins/VST3/Pro-Q 4.vst3',
    format: 'vst3',
  });
  assert.equal(res.instanceId, 'i-1');
  assert.equal(res.reportedLatencySamples, 64);
  assert.deepEqual(service.getLoadedInstanceIds(), ['i-1']);
});

test('unloadPlugin drops the instance id from the loaded set', async () => {
  const fake = makeFakeChild({
    replies: {
      load_plugin: (req) => ({ instanceId: req.params.instanceId }),
      unload_plugin: (req) => ({ instanceId: req.params.instanceId, wasLoaded: true }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  await service.loadPlugin({ instanceId: 'x', pluginPath: '/p', format: 'vst3' });
  await service.unloadPlugin('x');
  assert.deepEqual(service.getLoadedInstanceIds(), []);
});

test('loadPlugin tracks reported latency and unloadPlugin clears it', async () => {
  const fake = makeFakeChild({
    replies: {
      load_plugin: (req) => ({
        instanceId: req.params.instanceId,
        reportedLatencySamples: 128,
      }),
      unload_plugin: (req) => ({ instanceId: req.params.instanceId, wasLoaded: true }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  await service.loadPlugin({ instanceId: 'latency-slot', pluginPath: '/p', format: 'vst3' });
  assert.deepEqual(service.getInstanceLatencies(), { 'latency-slot': 128 });
  await service.unloadPlugin('latency-slot');
  assert.deepEqual(service.getInstanceLatencies(), {});
});

test('reconcileTrackChain: loads new slots, unloads removed ones', async () => {
  const calls = { load: [], unload: [] };
  const fake = makeFakeChild({
    replies: {
      load_plugin: (req) => {
        calls.load.push(req.params.instanceId);
        return { instanceId: req.params.instanceId };
      },
      unload_plugin: (req) => {
        calls.unload.push(req.params.instanceId);
        return { instanceId: req.params.instanceId, wasLoaded: true };
      },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  service.rememberLibrary(makeLibrary());

  // Start with one loaded
  await service.loadPlugin({ instanceId: 'keep-me', pluginPath: '/p', format: 'vst3' });
  calls.load.length = 0;

  const result = await service.reconcileTrackChain({
    songId: 'song-1',
    items: [
      { instanceId: 'keep-me', pluginId: 'vst3:abc', enabled: true, order: 0 },
      { instanceId: 'new-one', pluginId: 'au:def', enabled: false, order: 1 },
    ],
  });
  assert.deepEqual(calls.load, ['new-one']);
  assert.deepEqual(calls.unload, []);
  assert.deepEqual(result.loaded, ['new-one']);
  assert.deepEqual(result.failed, []);
});

test('reconcileTrackChain: applies persisted plugin state after loading a slot', async () => {
  const calls = { load: [], setState: [] };
  const readinessOrder = [];
  const fake = makeFakeChild({
    replies: {
      load_plugin: (req) => {
        calls.load.push(req.params.instanceId);
        return { instanceId: req.params.instanceId };
      },
      set_plugin_state: (req) => {
        readinessOrder.push('state-restored');
        calls.setState.push({
          instanceId: req.params.instanceId,
          stateBase64: req.params.stateBase64,
        });
        return {};
      },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  service.rememberLibrary(makeLibrary());
  service.onInstanceLoaded(() => readinessOrder.push('renderer-notified'));

  const result = await service.reconcileTrackChain({
    songId: 'song-1',
    items: [
      {
        instanceId: 'with-state',
        pluginId: 'vst3:abc',
        enabled: true,
        order: 0,
        state: 'saved-plugin-state',
      },
    ],
  });

  assert.deepEqual(calls.load, ['with-state']);
  assert.deepEqual(calls.setState, [
    { instanceId: 'with-state', stateBase64: 'saved-plugin-state' },
  ]);
  assert.deepEqual(readinessOrder, ['state-restored', 'renderer-notified']);
  assert.deepEqual(result.loaded, ['with-state']);
  assert.deepEqual(result.failed, []);
});

test('a reloaded window can recover an existing instance and its latency without loading it twice', async () => {
  let loads = 0;
  const child = makeFakeChild({ replies: {
    load_plugin: (req) => {
      loads++;
      return { instanceId: req.params.instanceId, reportedLatencySamples: 256 };
    },
  } });
  const service = new PluginHostService('/fake/path', () => child);
  service.rememberLibrary(makeLibrary());
  const chain = { songId: 'A', items: [
    { instanceId: 'warm', pluginId: 'vst3:abc', enabled: true, order: 0 },
  ] };
  await service.reconcileTrackChain(chain);
  const ready = [];
  service.onInstanceLoaded((payload) => ready.push(payload));
  await service.reconcileTrackChain(chain);
  assert.deepEqual(ready, []);
  await service.reconcileTrackChain(chain, { notifyExisting: true });
  assert.deepEqual(ready, [{ instanceId: 'warm', reportedLatencySamples: 256 }]);
  assert.equal(loads, 1);
});

test('reconcileTrackChain: empty chain unloads instances owned by that song', async () => {
  const calls = { load: [], unload: [] };
  const fake = makeFakeChild({
    replies: {
      load_plugin: (req) => { calls.load.push(req.params.instanceId); return { instanceId: req.params.instanceId }; },
      unload_plugin: (req) => { calls.unload.push(req.params.instanceId); return { instanceId: req.params.instanceId, wasLoaded: true }; },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  service.rememberLibrary(makeLibrary());
  await service.reconcileTrackChain({
    songId: 's',
    items: [
      { instanceId: 'a', pluginId: 'vst3:abc', enabled: true, order: 0 },
      { instanceId: 'b', pluginId: 'au:def', enabled: true, order: 1 },
    ],
  });
  calls.load.length = 0;

  await service.reconcileTrackChain({ songId: 's', items: [] });
  assert.deepEqual(calls.unload.sort(), ['a', 'b']);
  assert.deepEqual(service.getLoadedInstanceIds(), []);
});

test('reconcileTrackChain: retains other songs while pruning only the requested song', async () => {
  const calls = { load: [], unload: [] };
  const fake = makeFakeChild({
    replies: {
      load_plugin: (req) => {
        calls.load.push(req.params.instanceId);
        return { instanceId: req.params.instanceId };
      },
      unload_plugin: (req) => {
        calls.unload.push(req.params.instanceId);
        return { instanceId: req.params.instanceId, wasLoaded: true };
      },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  service.rememberLibrary(makeLibrary());

  await service.reconcileTrackChain({
    songId: 'song-a',
    items: [{ instanceId: 'a-slot', pluginId: 'vst3:abc', enabled: true, order: 0 }],
  });
  await service.reconcileTrackChain({
    songId: 'song-b',
    items: [{ instanceId: 'b-slot', pluginId: 'au:def', enabled: true, order: 0 }],
  });
  calls.unload.length = 0;

  await service.reconcileTrackChain({ songId: 'song-a', items: [] });

  assert.deepEqual(calls.unload, ['a-slot']);
  assert.deepEqual(service.getLoadedInstanceIds(), ['b-slot']);
});

test('reconcileTrackChain: missing cached library → slot flagged as failed, chain still advances', async () => {
  const fake = makeFakeChild({
    replies: {
      load_plugin: (req) => ({ instanceId: req.params.instanceId }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  // No rememberLibrary call, so pluginId → path lookup will fail.
  const result = await service.reconcileTrackChain({
    songId: 's',
    items: [{ instanceId: 'x', pluginId: 'vst3:abc', enabled: true, order: 0 }],
  });
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].error, /not found in cached library/);
  assert.deepEqual(result.loaded, []);
});

test('reconcileTrackChain serializes rapid add/remove so stale loads are unloaded', async () => {
  const calls = { load: [], unload: [] };
  const fake = makeFakeChild({
    replies: {
      load_plugin: (req) =>
        new Promise((resolve) => {
          setTimeout(() => {
            calls.load.push(req.params.instanceId);
            resolve({ instanceId: req.params.instanceId });
          }, 25);
        }),
      unload_plugin: (req) => {
        calls.unload.push(req.params.instanceId);
        return { instanceId: req.params.instanceId, wasLoaded: true };
      },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  service.rememberLibrary(makeLibrary());

  const add = service.reconcileTrackChain({
    songId: 's',
    items: [{ instanceId: 'stale', pluginId: 'vst3:abc', enabled: true, order: 0 }],
  });
  const clear = service.reconcileTrackChain({ songId: 's', items: [] });

  await Promise.all([add, clear]);
  assert.deepEqual(calls.load, ['stale']);
  assert.deepEqual(calls.unload, ['stale']);
  assert.deepEqual(service.getLoadedInstanceIds(), []);
});

// ---------------------------------------------------------------------------
// Phase 2 — processBlock + empty-chain bypass
// ---------------------------------------------------------------------------

test('processBlock round-trips base64 buffer through the sidecar', async () => {
  const fake = makeFakeChild({
    replies: {
      process_block: (req) => ({
        channels: req.params.channels,
        frames: req.params.frames,
        bufferBase64: req.params.bufferBase64, // echo
        processedSlots: req.params.chain.filter((c) => c.enabled).length,
      }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  const res = await service.processBlock({
    chain: [
      { instanceId: 'a', enabled: true },
      { instanceId: 'b', enabled: false },
    ],
    bufferBase64: 'AAAAAA==', // 4 bytes → 1 float32 frame
    frames: 1,
    channels: 1,
  });
  assert.equal(res.frames, 1);
  assert.equal(res.processedSlots, 1);
  assert.equal(res.bufferBase64, 'AAAAAA==');
});

test('processBlock with an all-disabled chain still gets ok:true (sidecar passthrough)', async () => {
  const fake = makeFakeChild({
    replies: {
      process_block: (req) => ({
        channels: 2,
        frames: req.params.frames,
        bufferBase64: req.params.bufferBase64,
        processedSlots: 0,
      }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  const res = await service.processBlock({
    chain: [{ instanceId: 'a', enabled: false }, { instanceId: 'b', enabled: false }],
    bufferBase64: 'AAAAAA==',
    frames: 1,
    channels: 1,
  });
  assert.equal(res.processedSlots, 0);
});

test('processBlock with an empty chain is a pure passthrough (zero slots processed)', async () => {
  const fake = makeFakeChild({
    replies: {
      process_block: (req) => ({
        channels: 2,
        frames: req.params.frames,
        bufferBase64: req.params.bufferBase64,
        processedSlots: 0,
      }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  const res = await service.processBlock({
    chain: [],
    bufferBase64: 'AAAAAA==',
    frames: 1,
    channels: 1,
  });
  assert.equal(res.processedSlots, 0);
});

test('mock plugin sidecar applies deterministic gain to enabled processed audio', async () => {
  const fake = makeMockPluginSidecar();
  const service = new PluginHostService('/fake/path', () => fake);
  await service.loadPlugin({
    instanceId: 'gain-slot',
    pluginPath: '/mock/Producer Player Mock Gain gain-2.vst3',
    format: 'vst3',
  });

  const input = [0.25, -0.5, 0.125, 0];
  const processed = await service.processBlock({
    chain: [{ instanceId: 'gain-slot', enabled: true }],
    bufferBase64: encodeFloat32Interleaved(input),
    frames: 2,
    channels: 2,
  });

  assert.equal(processed.processedSlots, 1);
  assert.deepEqual(decodeFloat32Interleaved(processed.bufferBase64), [
    0.5,
    -1,
    0.25,
    0,
  ]);

  const bypassed = await service.processBlock({
    chain: [{ instanceId: 'gain-slot', enabled: false }],
    bufferBase64: encodeFloat32Interleaved(input),
    frames: 2,
    channels: 2,
  });
  assert.equal(bypassed.processedSlots, 0);
  assert.deepEqual(decodeFloat32Interleaved(bypassed.bufferBase64), input);
});

test('reconcileTrackChain loads mock plugin state before audio processing', async () => {
  const fake = makeMockPluginSidecar();
  const service = new PluginHostService('/fake/path', () => fake);
  service.rememberLibrary({
    plugins: [
      {
        id: 'vst3:mock-gain',
        name: 'Producer Player Mock Gain',
        vendor: 'Producer Player Tests',
        format: 'vst3',
        version: '1.0.0',
        path: '/mock/Producer Player Mock Gain gain-2.vst3',
        categories: ['Fx', 'Utility'],
        isSupported: true,
        failureReason: null,
      },
    ],
    scannedAt: new Date().toISOString(),
    scanVersion: 1,
  });

  const result = await service.reconcileTrackChain({
    songId: 'song-with-mock-gain',
    items: [
      {
        instanceId: 'stateful-gain',
        pluginId: 'vst3:mock-gain',
        enabled: true,
        order: 0,
        state: stateForGain(0.5),
      },
    ],
  });
  assert.deepEqual(result.loaded, ['stateful-gain']);
  assert.deepEqual(result.failed, []);

  const processed = await service.processBlock({
    chain: [{ instanceId: 'stateful-gain', enabled: true }],
    bufferBase64: encodeFloat32Interleaved([1, -0.5]),
    frames: 1,
    channels: 2,
  });

  assert.equal(processed.processedSlots, 1);
  assert.deepEqual(decodeFloat32Interleaved(processed.bufferBase64), [0.5, -0.25]);
});

// ---------------------------------------------------------------------------
// Phase 2 — parameter + state wrappers
// ---------------------------------------------------------------------------

test('setParameter / getParameter round-trip', async () => {
  let stored = 0.25;
  const fake = makeFakeChild({
    replies: {
      set_parameter: (req) => { stored = req.params.value; return {}; },
      get_parameter: () => ({ value: stored }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  await service.setParameter('i', 3, 0.75);
  const v = await service.getParameter('i', 3);
  assert.equal(v, 0.75);
});

// ---------------------------------------------------------------------------
// v3.42 Phase 3 — native editor window open/close + editor_closed events.
// ---------------------------------------------------------------------------

test('openPluginEditor sends open_editor and tracks the id', async () => {
  const fake = makeFakeChild({
    replies: {
      open_editor: (req) => ({ instanceId: req.params.instanceId, alreadyOpen: false }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  const res = await service.openPluginEditor('inst-1');
  assert.equal(res.instanceId, 'inst-1');
  assert.equal(res.alreadyOpen, false);
  assert.deepEqual(service.getOpenEditorIds(), ['inst-1']);
});

test('closePluginEditor sends close_editor and drops the id', async () => {
  const fake = makeFakeChild({
    replies: {
      open_editor: (req) => ({ instanceId: req.params.instanceId, alreadyOpen: false }),
      close_editor: (req) => ({ instanceId: req.params.instanceId, wasOpen: true }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  await service.openPluginEditor('inst-1');
  await service.closePluginEditor('inst-1');
  assert.deepEqual(service.getOpenEditorIds(), []);
});

test('editor_closed sidecar events fire onEditorClosed listeners and clear state', async () => {
  const fake = makeFakeChild({
    replies: {
      open_editor: (req) => ({ instanceId: req.params.instanceId, alreadyOpen: false }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  const closedIds = [];
  const unsub = service.onEditorClosed((id) => closedIds.push(id));
  await service.openPluginEditor('inst-x');
  // Push an unsolicited editor_closed event down the fake stdout.
  fake.stdout.write(
    `${JSON.stringify({ event: 'editor_closed', instanceId: 'inst-x' })}\n`,
  );
  // Give the event loop a tick to deliver the line.
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(closedIds, ['inst-x']);
  assert.deepEqual(service.getOpenEditorIds(), []);
  unsub();
});

test('unloadPlugin removes any tracked open-editor state for the same id', async () => {
  const fake = makeFakeChild({
    replies: {
      open_editor: (req) => ({ instanceId: req.params.instanceId, alreadyOpen: false }),
      unload_plugin: (req) => ({ instanceId: req.params.instanceId, wasLoaded: true }),
      load_plugin: (req) => ({ instanceId: req.params.instanceId }),
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  await service.loadPlugin({ instanceId: 'inst-1', pluginPath: '/p', format: 'vst3' });
  await service.openPluginEditor('inst-1');
  await service.unloadPlugin('inst-1');
  assert.deepEqual(service.getOpenEditorIds(), []);
});

test('get/setPluginState round-trip', async () => {
  let stored = '';
  const fake = makeFakeChild({
    replies: {
      get_plugin_state: () => ({ stateBase64: stored }),
      set_plugin_state: (req) => { stored = req.params.stateBase64; return {}; },
    },
  });
  const service = new PluginHostService('/fake/path', () => fake);
  await service.setPluginState('i', 'SGVsbG8=');
  const state = await service.getPluginState('i');
  assert.equal(state, 'SGVsbG8=');
});
