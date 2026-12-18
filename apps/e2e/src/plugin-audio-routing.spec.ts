// Verify saved plugin bypass state in an isolated app, with onboarding out of the way.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  cleanupE2ETestDirectories,
  createE2ETestDirectories,
  launchProducerPlayer,
  suppressAgentPanelOnboarding,
} from './helpers/electron-app';

/**
 * v3.41 — Phase 2: plugin-host audio routing + bypass invariants.
 *
 * This spec asserts the IPC-and-state wiring that Phase 2 lights up:
 *   - Adding a plugin stamps the chain in persisted state, with a stable
 *     `instanceId` that survives reload.
 *   - Toggling a plugin off drops the enabled count to zero (which the
 *     renderer uses as the signal to bypass the sidecar entirely —
 *     Ethan's "no plugins, no effect" invariant).
 *   - Removing the last plugin leaves an empty chain in state, which the
 *     renderer treats as a full bypass.
 *
 * We deliberately do NOT test the native sidecar binary end-to-end here —
 * CI runners don't have JUCE installed and wouldn't have the plugins to
 * load anyway. The sidecar's own `process_block` + `load_plugin` behaviour
 * is covered by `apps/electron/test/plugin-host-service.test.cjs` with a
 * scriptable fake child (hermetic, no binary).
 */

async function writeTestWav(filePath: string, durationMs = 3_000, polarity = 0): Promise<void> {
  const sampleRate = 44_100;
  const frequencyHz = 440;
  const sampleCount = Math.floor((sampleRate * durationMs) / 1000);

  const channels = 1;
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = sampleCount * blockAlign;

  const buffer = Buffer.alloc(44 + dataSize);
  let offset = 0;

  buffer.write('RIFF', offset); offset += 4;
  buffer.writeUInt32LE(36 + dataSize, offset); offset += 4;
  buffer.write('WAVE', offset); offset += 4;
  buffer.write('fmt ', offset); offset += 4;
  buffer.writeUInt32LE(16, offset); offset += 4;
  buffer.writeUInt16LE(1, offset); offset += 2;
  buffer.writeUInt16LE(channels, offset); offset += 2;
  buffer.writeUInt32LE(sampleRate, offset); offset += 4;
  buffer.writeUInt32LE(byteRate, offset); offset += 4;
  buffer.writeUInt16LE(blockAlign, offset); offset += 2;
  buffer.writeUInt16LE(bitsPerSample, offset); offset += 2;
  buffer.write('data', offset); offset += 4;
  buffer.writeUInt32LE(dataSize, offset); offset += 4;

  for (let index = 0; index < sampleCount; index += 1) {
    const sample = Math.sin((2 * Math.PI * frequencyHz * index) / sampleRate);
    const value = polarity ? polarity * (0.25 + sample * 0.1) : sample * 0.38;
    buffer.writeInt16LE(Math.floor(value * 32767), offset);
    offset += 2;
  }

  await fs.writeFile(filePath, buffer);
}

const FAKE_LIBRARY = {
  scannedAt: new Date().toISOString(),
  scanVersion: 1,
  plugins: [
    {
      id: 'au:test-fake-limiter',
      name: 'Fake Limiter',
      vendor: 'Test Labs',
      format: 'au' as const,
      version: '1.0.0',
      path: '/Library/Audio/Plug-Ins/Components/FakeLimiter.component',
      categories: ['Dynamics'],
      isSupported: true,
      failureReason: null,
    },
  ],
};

async function seedFakePluginLibrary(page: import('@playwright/test').Page): Promise<void> {
  await page.waitForFunction(
    () =>
      typeof (window as unknown as {
        __producerPlayerSetPluginLibrary?: unknown;
      }).__producerPlayerSetPluginLibrary === 'function',
    null,
    { timeout: 10_000 },
  );
  await page.evaluate((library) => {
    (window as unknown as {
      __producerPlayerDisablePluginLibraryBootstrap?: boolean;
      __producerPlayerSetPluginLibrary?: (library: unknown) => void;
    }).__producerPlayerDisablePluginLibraryBootstrap = true;
    (window as unknown as {
      __producerPlayerSetPluginLibrary?: (library: unknown) => void;
    }).__producerPlayerSetPluginLibrary?.(library);
  }, FAKE_LIBRARY);
}

async function getPersistedEnabledPluginCount(
  page: import('@playwright/test').Page,
): Promise<number> {
  return page.evaluate(async () => {
    const api = (window as unknown as {
      producerPlayer?: {
        getLibrarySnapshot: () => Promise<{ songs: Array<{ id: string }> }>;
        getTrackPluginChain: (id: string) => Promise<{
          items: Array<{ enabled: boolean }>;
        }>;
      };
    }).producerPlayer;
    if (!api) throw new Error('producerPlayer API unavailable');
    const snap = await api.getLibrarySnapshot();
    const songId = snap.songs[0]?.id;
    if (!songId) throw new Error('no song');
    const chain = await api.getTrackPluginChain(songId);
    return chain.items.filter((i) => i.enabled).length;
  });
}

test.describe('Plugin audio routing invariants @smoke', () => {
  test('empty chain + toggle-off + remove all respect the bypass invariant @smoke', async () => {
    const directories = await createE2ETestDirectories('plugin-audio-routing');
    await writeTestWav(path.join(directories.fixtureDirectory, 'Plugin Routing Test v1.wav'));
    const { electronApp, page } = await launchProducerPlayer(directories.userDataDirectory);

    try {
      await suppressAgentPanelOnboarding(page);
      await seedFakePluginLibrary(page);

      await page.evaluate(async (folderPath) => {
        const api = (window as unknown as {
          producerPlayer?: { linkFolder: (path: string) => Promise<void> };
        }).producerPlayer;
        if (!api) throw new Error('producerPlayer API unavailable');
        await api.linkFolder(folderPath);
      }, directories.fixtureDirectory);

      await expect(page.getByTestId('main-list-row')).toHaveCount(1);
      await page.getByTestId('main-list-row').first().click();

      await seedFakePluginLibrary(page);

      await expect(page.getByTestId('analysis-expand-button')).toBeEnabled();
      await page.getByTestId('analysis-expand-button').click();
      await expect(page.getByTestId('analysis-modal')).toBeVisible();

      const strip = page.getByTestId('plugin-chain-strip-fullscreen');
      await expect(strip).toBeVisible();

      // Scenario 1 — Empty chain is visible. The renderer's Phase 2 bypass
      // path kicks in when `chain.items.filter(i => i.enabled).length === 0`.
      // Here we assert the state: zero pills, empty affordance shown.
      await expect(strip.getByTestId('plugin-chain-strip-empty')).toBeVisible();
      await expect(strip.getByTestId('plugin-pill')).toHaveCount(0);

      // Scenario 2 — Add one plugin, then toggle off. The enabled count
      // drops to zero → renderer bypasses the sidecar. We assert the data
      // attribute the renderer reads from (`data-enabled="false"`).
      await strip.getByTestId('plugin-chain-strip-add').click();
      const dialog = page.getByTestId('plugin-browser-dialog');
      await expect(dialog).toBeVisible();
      await dialog.getByTestId('plugin-browser-dialog-row').first().click();
      await expect(strip.getByTestId('plugin-pill')).toHaveCount(1);
      await expect(strip.getByTestId('plugin-pill').first()).toHaveAttribute(
        'data-enabled',
        'true',
      );

      // Regression guard for the Cafe Loulou nightmare: as soon as a saved
      // insert exists, the ordinary-looking track row is forbidden. The text
      // count is permanent, the row gets its accent class, and the per-slot
      // icon reports the configured state without claiming native processing.
      const trackRow = page.getByTestId('main-list-row').first();
      const trackPluginIndicator = trackRow.getByTestId('track-plugin-indicator');
      await expect(trackRow).toHaveClass(/has-plugin-chain/);
      await expect(trackRow).toHaveAttribute('data-plugin-count', '1');
      await expect(trackPluginIndicator).toContainText('Plugins 1');
      await expect(trackPluginIndicator).toHaveAttribute('data-enabled-count', '1');

      await strip.getByTestId('plugin-pill-toggle').first().click();
      await expect(strip.getByTestId('plugin-pill').first()).toHaveAttribute(
        'data-enabled',
        'false',
      );
      await expect(trackPluginIndicator).toHaveAttribute('data-bypassed-count', '1');
      await expect(trackRow).toHaveClass(/has-plugin-chain-attention/);

      // The floating song switcher is the other primary song-selection
      // surface. It must repeat the same explicit plugin count so switching
      // tracks cannot make the warning disappear. Invoke the actual DOM click
      // handler because headless Linux/Windows may open the unavailable-agent
      // panel above this floating button; a coordinate click would then test
      // z-index overlap rather than the song-switcher indicator contract.
      await page.getByTestId('quick-switcher-button').evaluate((button) => {
        (button as HTMLButtonElement).click();
      });
      const switcherIndicator = page.getByTestId('quick-switcher-plugin-indicator');
      await expect(switcherIndicator).toContainText('Plugins 1');
      await expect(switcherIndicator).toHaveAttribute('data-bypassed-count', '1');
      await page.getByTestId('quick-switcher-close').evaluate((button) => {
        (button as HTMLButtonElement).click();
      });

      // Scenario 3 — Read chain back from IPC and confirm the enabled-count
      // is zero. That's exactly the signal the renderer's bypass branch
      // reads, so asserting it at the IPC layer proves the invariant.
      // The toggle updates the pill optimistically before the IPC mutation
      // round-trip finishes. Wait for the persisted chain to catch up so
      // this assertion covers the real bypass signal without racing CI.
      await expect
        .poll(() => getPersistedEnabledPluginCount(page), {
          message: 'persisted plugin chain should have zero enabled plugins',
        })
        .toBe(0);

      // Scenario 4 — Remove the last plugin. Empty chain = full bypass.
      await strip.getByTestId('plugin-pill-remove').first().click();
      await expect(strip.getByTestId('plugin-pill')).toHaveCount(0);
      await expect(strip.getByTestId('plugin-chain-strip-empty')).toBeVisible();
      await expect(trackRow.getByTestId('track-plugin-indicator')).toHaveCount(0);
      await expect(trackRow).toHaveAttribute('data-plugin-count', '0');

      const chainItemsCount = await page.evaluate(async () => {
        const api = (window as unknown as {
          producerPlayer?: {
            getLibrarySnapshot: () => Promise<{ songs: Array<{ id: string }> }>;
            getTrackPluginChain: (id: string) => Promise<{ items: unknown[] }>;
          };
        }).producerPlayer;
        if (!api) throw new Error('producerPlayer API unavailable');
        const snap = await api.getLibrarySnapshot();
        const songId = snap.songs[0]?.id;
        if (!songId) throw new Error('no song');
        const chain = await api.getTrackPluginChain(songId);
        return chain.items.length;
      });
      expect(chainItemsCount).toBe(0);
    } finally {
      await electronApp.close();
      await cleanupE2ETestDirectories(directories);
    }
  });
});

// Exercise the actual player, saved state, Chromium audio callback and IPC.
// Only the out-of-process effect is simulated so CI can force precise misses.
// A zero or repeated block in the queued music fails even if all UI labels pass.
// — GPT-6.3 Astra
type ProbeWindow = Window & {
  probe: { nodes: number; levels: number[]; mic: number; mismatches: number; outgoing: number; incoming: number; wrongSong: number };
  producerPlayer: {
    linkFolder: (path: string) => Promise<void>;
    getEnvironment: () => Promise<{ pluginHostAvailable: boolean }>;
  };
  __producerPlayerGetPlaybackEventLog: () => { event: string }[];
  __producerPlayerGetPlaybackHandoffState: () => {
    audioPaused: boolean;
    outputPeakLinear: number;
    pluginAudioBridge: { routeMode: string; lateRepliesDiscarded: number };
  };
};

type SimulatedHost = typeof globalThis & {
  dropNext?: boolean;
  releaseBlock?: () => void;
  sentOrder: string[];
  reloads: number;
};

async function withAudioProbe(
  exercise: (app: Awaited<ReturnType<typeof launchProducerPlayer>>) => Promise<void>,
  available = true,
  boundaryTest = false,
): Promise<void> {
  const dirs = await createE2ETestDirectories('plugin-music');
  await writeTestWav(path.join(dirs.fixtureDirectory, 'Music A v1.wav'), boundaryTest ? 2513 : 50_000, boundaryTest ? 1 : 0);
  await writeTestWav(path.join(dirs.fixtureDirectory, 'Music B v1.wav'), 3_000, boundaryTest ? -1 : 0);
  const app = await launchProducerPlayer(dirs.userDataDirectory);
  const { electronApp, page } = app;
  try {
    const environment = await page.evaluate(() => (window as unknown as ProbeWindow).producerPlayer.getEnvironment());
    await electronApp.evaluate(({ ipcMain }, settings) => {
      ipcMain.removeHandler('producer-player:get-environment');
      ipcMain.handle('producer-player:get-environment', () => settings);
      const host = globalThis as SimulatedHost;
      host.sentOrder = [];
      const name = 'producer-player:plugin-process-block';
      ipcMain.removeHandler(name);
      ipcMain.handle(name, async (_, request) => {
        const data = Buffer.from(request.bufferBase64, 'base64');
        const samples = new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4);
        host.sentOrder = [];
        for (const slot of request.chain) {
          host.sentOrder.push(slot.instanceId);
          const gain = 0.5 * slot.inputGainLinear * slot.outputGainLinear;
          for (let i = 0; i < samples.length; i++) samples[i] *= gain;
        }
        if (host.dropNext) {
          host.dropNext = false;
          await new Promise<void>((resolve) => { host.releaseBlock = resolve; });
        }
        return { ...request, processedSlots: request.chain.length, bufferBase64: data.toString('base64') };
      });
    }, { ...environment, pluginHostAvailable: available });
    await page.addInitScript((checkBoundary) => {
      const win = window as unknown as ProbeWindow;
      win.probe = { nodes: 0, levels: [], mic: 0, mismatches: 0, outgoing: 0, incoming: 0, wrongSong: 0 };
      navigator.mediaDevices.getUserMedia = async () => {
        win.probe.mic += 1;
        throw new Error('Unexpected microphone request');
      };
      const create = AudioContext.prototype.createScriptProcessor;
      AudioContext.prototype.createScriptProcessor = function (...args) {
        const node = create.apply(this, args);
        if (args[0] !== 4096) return node;
        win.probe.nodes += 1;
        const queued: Float32Array[] = [];
        // Register after the application installs its processing callback.
        queueMicrotask(() => node.addEventListener('audioprocess', (event) => {
          queued.push(event.inputBuffer.getChannelData(0).slice());
          if (queued.length <= 2) return;
          const source = queued.shift()!;
          const output = event.outputBuffer.getChannelData(0);
          if (checkBoundary) {
            // The sign identifies each song independently of callback timing and
            // of the app's own routing logic. Only A has a half-gain insert.
            // Found and fixed by GPT-6.3 Astra.
            const right = event.outputBuffer.getChannelData(1);
            for (let frame = 0; frame < source.length; frame++) {
              const value = source[frame];
              if (Math.abs(value) < 0.05) continue;
              if (value > 0) win.probe.outgoing++;
              else win.probe.incoming++;
              const expected = value > 0 ? value * 0.5 : value;
              if (output[frame] !== expected || right[frame] !== expected) win.probe.wrongSong++;
            }
            return;
          }
          let energy = 0, cross = 0;
          // Exclude the bounded smoothing ramp on deliberate gain changes.
          for (let i = 128; i < source.length; i++) {
            energy += source[i] ** 2;
            cross += source[i] * output[i];
          }
          if (energy < 0.01) return;
          const multiplier = cross / energy;
          if (output.some((sample, i) => i >= 128 && Math.abs(sample - multiplier * source[i]) > 1e-5)) {
            win.probe.mismatches += 1;
          }
          win.probe.levels.push(Math.round(multiplier * 100));
        }));
        return node;
      };
    }, boundaryTest);
    await suppressAgentPanelOnboarding(page);
    await page.evaluate((p) => (window as unknown as ProbeWindow).producerPlayer.linkFolder(p), dirs.fixtureDirectory);
    await expect(page.getByTestId('main-list-row')).toHaveCount(2);
    await page.getByTestId('main-list-row').filter({ hasText: 'Music A' }).click();
    await page.getByTestId('inspector-version-row').first().getByRole('button', { name: 'Cue' }).click();
    await expect(page.getByTestId('player-track-name')).toContainText('Music A');
    await seedFakePluginLibrary(page);
    await page.getByTestId('analysis-expand-button').click();
    await expect(page.getByTestId('plugin-chain-strip-fullscreen')).toBeVisible();
    try {
      await exercise(app);
    } catch (error) {
      console.error('Audio probe', await page.evaluate(() => {
        const win = window as unknown as ProbeWindow;
        return { ...win.__producerPlayerGetPlaybackHandoffState().pluginAudioBridge,
          nodes: win.probe.nodes, recent: win.probe.levels.slice(-8),
          events: win.__producerPlayerGetPlaybackEventLog()
            .filter((entry: { event: string }) => entry.event.startsWith('plugin-')).slice(-8) };
      }));
      throw error;
    }
    expect(await page.evaluate(() => (window as unknown as ProbeWindow).probe.mic)).toBe(0);
  } finally {
    await electronApp.close();
    await cleanupE2ETestDirectories(dirs);
  }
}

type ProbeApp = Awaited<ReturnType<typeof launchProducerPlayer>>;

async function addSlot({ page }: ProbeApp): Promise<string> {
  const strip = page.getByTestId('plugin-chain-strip-fullscreen');
  const slots = strip.getByTestId('plugin-pill');
  const previous = await slots.count();
  await strip.getByTestId('plugin-chain-strip-add').click();
  await page.getByTestId('plugin-browser-dialog-row').first().click();
  await expect(slots).toHaveCount(previous + 1);
  return (await slots.last().getAttribute('data-instance-id'))!;
}

async function loaded({ electronApp }: ProbeApp, id: string): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }, instanceId) => {
    BrowserWindow.getAllWindows()[0].webContents.send('producer-player:plugin-instance-loaded-event',
      { instanceId, reportedLatencySamples: 0 });
  }, id);
}

async function expectLevel({ page }: ProbeApp, percent: number): Promise<void> {
  await expect.poll(() => page.evaluate(
    () => (window as unknown as ProbeWindow).probe.levels.slice(-3)
  )).toEqual([percent, percent, percent]);
}

test('live plugin output follows bypass, gains, order, browsing, a missed deadline and restart', async () => {
  await withAudioProbe(async (app) => {
    const { page, electronApp } = app;
    const strip = page.getByTestId('plugin-chain-strip-fullscreen');
    const first = await addSlot(app);
    await loaded(app, first);
    await expect(strip.getByTestId('plugin-pill-edit')).toBeEnabled();
    await page.getByTestId('analysis-overlay-play-toggle').click();
    await expectLevel(app, 50);
    await page.keyboard.press('Escape');
    await page.getByTestId('main-list-row').filter({ hasText: 'Music B' }).click();
    await expect(page.getByTestId('player-track-name')).toContainText('Music A');
    await page.getByTestId('main-list-row').filter({ hasText: 'Music A' }).click();
    await page.getByTestId('analysis-expand-button').click();
    await expectLevel(app, 50);
    const toggle = strip.getByTestId('plugin-pill-toggle').first();
    await toggle.click();
    await expectLevel(app, 100);
    await toggle.click();
    await expectLevel(app, 50);
    const gain = strip.getByTestId('plugin-pill-gain-output-slider').first();
    await gain.press('End');
    await expectLevel(app, 100);
    // No silence is allowed until the producer actually requests zero gain.
    expect(await page.evaluate(() => (window as unknown as ProbeWindow).probe.levels.includes(0))).toBe(false);
    await gain.press('Home');
    await expectLevel(app, 0);
    await gain.press('End');
    await expectLevel(app, 100);
    const second = await addSlot(app);
    await loaded(app, second);
    await expectLevel(app, 50);
    await strip.getByTestId('plugin-pill-move-up').last().click();
    await expect.poll(() => electronApp.evaluate(() => (globalThis as SimulatedHost).sentOrder))
      .toEqual([second, first]);
    await page.keyboard.press('Escape');
    await electronApp.evaluate(() => { (globalThis as SimulatedHost).dropNext = true; });
    await expectLevel(app, 100);
    await expect(page.getByTestId('plugin-output-status')).toContainText('Pause and play');
    await electronApp.evaluate(() => (globalThis as SimulatedHost).releaseBlock!());
    await expect.poll(() => page.evaluate(() => (window as unknown as ProbeWindow)
      .__producerPlayerGetPlaybackHandoffState().pluginAudioBridge.lateRepliesDiscarded)).toBe(1);
    await page.getByTestId('player-play-toggle').click();
    await expect(page.getByTestId('player-play-toggle')).toHaveAttribute('aria-label', 'Play');
    await page.getByTestId('player-play-toggle').click();
    await expectLevel(app, 50);
    await expect(page.getByTestId('plugin-output-status')).toHaveCount(0);
    const probe = await page.evaluate(() => (window as unknown as ProbeWindow).probe);
    expect(probe.nodes).toBe(1);
    expect(probe.mismatches).toBe(0);
    expect(probe.levels.every((level) => [0, 50, 100].includes(level))).toBeTruthy();
  });
});

for (const first of ['A', 'B']) {
  test(`autoplay keeps each song's samples on its own plugin chain starting with ${first}`, async () => {
    await withAudioProbe(async (app) => {
      const { page } = app;
      const id = await addSlot(app);
      await loaded(app, id);
      await expect(page.getByTestId('plugin-chain-strip-fullscreen').getByTestId('plugin-pill-edit')).toBeEnabled();
      await page.keyboard.press('Escape');
      await page.evaluate(async (start) => {
        const api = (window as unknown as { producerPlayer: {
          getLibrarySnapshot(): Promise<{ songs: Array<{ id: string; title: string }> }>;
          reorderSongs(ids: string[]): Promise<void>;
        } }).producerPlayer;
        const { songs } = await api.getLibrarySnapshot();
        const ordered = songs.slice().sort((a, b) => a.title.localeCompare(b.title));
        if (start === 'B') ordered.reverse();
        await api.reorderSongs(ordered.map((song) => song.id));
      }, first);
      await expect(page.getByTestId('main-list-row').first()).toContainText('Music ' + first);
      await page.getByTestId('main-list-row').first().click();
      await page.getByTestId('inspector-version-row').first().getByRole('button', { name: 'Cue' }).click();
      await expect(page.getByTestId('player-track-name')).toContainText('Music ' + first);
      await page.getByTestId('player-play-toggle').click();
      await page.waitForFunction(() => {
        const probe = (window as unknown as ProbeWindow).probe;
        return probe.outgoing > 24000 && probe.incoming > 24000;
      }, null, { timeout: 12_000 });
      const probe = await page.evaluate(() => (window as unknown as ProbeWindow).probe);
      expect(probe.wrongSong).toBe(0);
      expect(probe.nodes).toBe(1);
    }, true, true);
  });
}

test('remembers an EQ edit on its own without turning EQ back on', async () => {
  await withAudioProbe(async ({ page }) => {
    const mid = page.getByTestId('eq-band-slider-3').locator('.eq-slider-track');
    const toggle = page.getByTestId('eq-toggle');
    const savedMid = () => page.evaluate(async () => {
      const api = (window as unknown as { producerPlayer: {
        getUserState(): Promise<{ eqLiveStates: Record<string, { gains: number[] }> }>;
      } }).producerPlayer;
      return Object.values((await api.getUserState()).eqLiveStates).some((state) => state.gains[3] < -3);
    });
    await expect(toggle).toHaveText('EQ Off');
    await toggle.click();
    await mid.scrollIntoViewIfNeeded();
    const bounds = await mid.boundingBox();
    if (!bounds) throw new Error('Missing EQ slider');
    await mid.click({ position: { x: bounds.width / 4, y: bounds.height / 2 } });
    const adjusted = await mid.getAttribute('title');
    if (!adjusted) throw new Error('Missing mid gain');
    expect(adjusted).toMatch(/Mid: -/);
    await expect.poll(savedMid).toBe(true);
    await page.reload();
    await expect(page.getByTestId('main-list-row')).toHaveCount(2);
    await page.getByTestId('main-list-row').filter({ hasText: 'Music A' }).click();
    await page.getByTestId('inspector-version-row').first().getByRole('button', { name: 'Cue' }).click();
    await page.getByTestId('analysis-expand-button').click();
    await expect(toggle).toHaveText('EQ Off');
    await expect(mid).toHaveAttribute('title', adjusted);
  });
});

test('bypassed plugins add no queue and Side remains visible until stereo is restored', async () => {
  await withAudioProbe(async (app) => {
    const { page } = app;
    const id = await addSlot(app);
    await page.getByTestId('plugin-chain-strip-fullscreen').getByTestId('plugin-pill-toggle').click();
    const cold = page.getByTestId('plugin-chain-strip-fullscreen');
    for (const control of ['plugin-pill-edit', 'plugin-pill-name']) {
      await expect(cold.getByTestId(control)).toHaveAttribute('title', 'Bypassed');
    }
    await loaded(app, id);
    await page.getByTestId('mid-side-mode-side').click();
    await page.keyboard.press('Escape');
    await page.getByTestId('player-play-toggle').click();
    const restore = page.getByTestId('restore-stereo');
    await expect(restore).toContainText('Side only');
    await page.waitForFunction(() => !(window as unknown as ProbeWindow).__producerPlayerGetPlaybackHandoffState().audioPaused);
    await expect.poll(() => page.evaluate(() => (window as unknown as ProbeWindow)
      .__producerPlayerGetPlaybackHandoffState().outputPeakLinear)).toBe(0);
    await restore.click();
    await expect(restore).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (window as unknown as ProbeWindow)
      .__producerPlayerGetPlaybackHandoffState().outputPeakLinear)).toBeGreaterThan(0.05);
    expect(await page.evaluate(() => (window as unknown as ProbeWindow).probe.nodes)).toBe(0);
  });
});

test('two rapid host exits stop automatic reload until a plugin edit', async () => {
  await withAudioProbe(async (app) => {
    const { page, electronApp } = app;
    const strip = page.getByTestId('plugin-chain-strip-fullscreen');
    const slot = await addSlot(app);
    await loaded(app, slot);
    await expect(strip.getByTestId('plugin-pill-edit')).toBeEnabled();
    await electronApp.evaluate(({ ipcMain }, instanceId) => {
      const host = globalThis as SimulatedHost;
      host.reloads = 0;
      ipcMain.removeHandler('producer-player:plugin-get-track-chain');
      ipcMain.handle('producer-player:plugin-get-track-chain', (_, songId, options) => {
        if (options?.reconcilePlugins) host.reloads++;
        return { songId, items: [{ instanceId, enabled: true, order: 0 }] };
      });
    }, slot);
    const crash = () => electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('producer-player:plugin-sidecar-exited-event',
        { code: null, signal: 'SIGSEGV', expected: false });
    });
    const reloads = () => electronApp.evaluate(() => (globalThis as SimulatedHost).reloads);
    await crash();
    await expect.poll(reloads).toBe(1);
    await loaded(app, slot);
    await crash();
    await expect(strip.getByTestId('plugin-chain-strip-unstable')).toBeVisible();
    await expect(strip.getByTestId('plugin-pill-edit')).toBeDisabled();
    await page.getByTestId('analysis-overlay-play-toggle').click();
    await page.waitForFunction(() => !(window as unknown as ProbeWindow).__producerPlayerGetPlaybackHandoffState().audioPaused);
    await page.getByTestId('analysis-overlay-play-toggle').click();
    await page.waitForFunction(() => (window as unknown as ProbeWindow).__producerPlayerGetPlaybackHandoffState().audioPaused);
    expect(await reloads()).toBe(1);
    await strip.getByTestId('plugin-pill-toggle').click();
    await expect(strip.getByTestId('plugin-chain-strip-unstable')).toHaveCount(0);
  });
});

test('a build without a plugin host explains the disabled scan action', async () => {
  await withAudioProbe(async ({ page }) => {
    await page.getByTestId('plugin-chain-strip-fullscreen').getByTestId('plugin-chain-strip-add').click();
    await expect(page.getByTestId('plugin-browser-dialog-scan')).toBeDisabled();
    await expect(page.getByTestId('plugin-scan-unavailable')).toContainText(/missing|only available on Mac/);
  }, false);
});
