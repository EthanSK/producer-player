import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlbumTransport } from './albumTransport';

describe('clean album playback', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reuses a pending song, then cancels both starts on seek, repeat and pause', async () => {
    const { audio, context, nodes, read } = await playing();
    await Promise.all([audio.prepareNext('b', 'b.wav', 2), audio.prepareNext('b', 'b.wav', 2)]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(nodes[1].start).toHaveBeenCalledWith(12.01, 0);
    context.currentTime = 10.25;
    audio.currentTime = 1;
    expect(nodes[0].stop).toHaveBeenCalledOnce();
    expect(nodes[1].stop).toHaveBeenCalledOnce();
    expect(nodes[2].start).toHaveBeenCalledWith(10.26, 1);
    expect(nodes[3].start).toHaveBeenCalledWith(11.26, 0);
    audio.setRepeatOne(true);
    expect(nodes[2].loop).toBe(true);
    expect(nodes[3].stop).toHaveBeenCalledOnce();
    context.currentTime = 12;
    expect(audio.currentTime).toBe(0.74);
    audio.setRepeatOne(false);
    expect(nodes[4].start).toHaveBeenCalledWith(13.26, 0);
    audio.pause();
    expect(nodes[2].stop).toHaveBeenCalledOnce();
    expect(nodes[4].stop).toHaveBeenCalledOnce();
    context.currentTime = 15;
    await audio.play();
    expect(nodes[5].start).toHaveBeenCalledWith(15.01, 0.74);
    audio.clearNext();
    expect(nodes[6].stop).toHaveBeenCalledOnce();
    expect(nodes[5].stop).not.toHaveBeenCalled();
    audio.clear();
  });

  it('allows the audio thread to advance a block before a start without overlapping the next song', async () => {
    const { audio, context, nodes } = await playing();
    context.currentTime += 128 / context.sampleRate;
    expect(audio.currentTime).toBe(0);
    expect(nodes[0].start.mock.calls[0][0]).toBeGreaterThan(context.currentTime);
    await audio.prepareNext('b', 'b.wav', 2);
    audio.currentTime = 1.5;
    expect(audio.currentTime).toBe(1.5);
    audio.setRepeatOne(true);
    context.currentTime += 128 / context.sampleRate;
    audio.setRepeatOne(false);
    expect(audio.currentTime).toBe(1.5);
    const start = nodes[2].start.mock.calls[0][0];
    expect(start).toBeGreaterThan(context.currentTime);
    expect(nodes[4].start).toHaveBeenCalledWith(start + 0.5, 0);
    audio.clear();
  });

  it('rejects a replacement export at the same URL and never restarts a scheduled intro', async () => {
    const { audio, nodes, context } = await playing();
    await audio.prepareNext('b1', 'b.wav', 2);
    await audio.prepareNext('b2', 'b.wav', 2);
    expect(nodes[1].stop).toHaveBeenCalledOnce();
    context.currentTime = 12.25;
    nodes[0].onended?.();
    await audio.play();
    expect(audio.adopt('b1', 'b.wav')).toBe(false);
    expect(audio.adopt('b2', 'b.wav')).toBe(true);
    expect(audio.currentTime).toBe(0.24);
    expect(nodes).toHaveLength(3);
    audio.clear();
  });

  it('delivers the end of a short interlude if the UI was busy for the entire song', async () => {
    const { audio, nodes, context } = await playing();
    const ended = vi.fn();
    audio.addEventListener('ended', ended);
    await audio.prepareNext('b', 'b.wav', 2);
    context.currentTime = 14;
    nodes[0].onended?.();
    nodes[1].onended?.();
    expect(audio.adopt('b', 'b.wav')).toBe(true);
    await Promise.resolve();
    expect(audio.ended).toBe(true);
    expect(ended).toHaveBeenCalledTimes(2);
    audio.clear();
  });

  it('streams long or oversized audio and discards a late fetch after a skip', async () => {
    const { audio, nodes, read } = await playing();
    let finishFetch!: (response: Response) => void;
    read.mockImplementationOnce(() => new Promise<Response>((resolve) => { finishFetch = resolve; }));
    const stale = audio.prepareNext('b', 'b.wav', 2);
    audio.setSource('long.wav', true, 7200);
    expect(await stale).toBe(false);
    finishFetch(file());
    await vi.waitFor(() => expect(audio.media.src).toBe('long.wav'));
    expect(read).toHaveBeenCalledTimes(2);
    expect(nodes).toHaveLength(1);
    read.mockResolvedValueOnce(new Response(null, { headers: { 'Content-Length': '1000000000' } }));
    audio.setSource('large.wav', true, 2);
    await vi.waitFor(() => expect(audio.media.src).toBe('large.wav'));
    expect(audio.clocked).toBe(false);
    expect(await audio.prepareNext('c', 'c.wav', 2)).toBe(true);
    audio.setSource('c.wav', true, 2, 'c');
    await Promise.resolve();
    expect(audio.currentSrc).toBe('c.wav');
    expect(audio.clocked).toBe(true);
    expect(read).toHaveBeenCalledTimes(4);
    audio.clear();
  });
});

function file(): Response {
  return new Response(new Uint8Array(8), { headers: { 'Content-Length': '8' } });
}

async function playing() {
  class Media extends EventTarget {
    src = '';
    hasAttribute() { return !!this.src; }
    removeAttribute() { this.src = ''; }
    load() {}
    pause() {}
  }
  const read = vi.fn(async () => file());
  vi.stubGlobal('Audio', Media);
  vi.stubGlobal('fetch', read);
  const context = {
    currentTime: 10,
    sampleRate: 48000,
    decodeAudioData: async () => ({ length: 96000, numberOfChannels: 2, duration: 2, sampleRate: 48000 }),
    createBufferSource: () => {
      const node = {
        context, loop: false, onended: null as (() => void) | null,
        start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn(),
      };
      nodes.push(node);
      return node;
    },
  };
  const nodes: Array<{
    loop: boolean;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onended: (() => void) | null;
  }> = [];
  const audio = new AlbumTransport();
  audio.connect({ context } as unknown as GainNode);
  const ready = new Promise<void>((resolve) => audio.addEventListener('canplay', () => resolve()));
  audio.setSource('a.wav', true, 2);
  await ready;
  await audio.play();
  return { audio, nodes, context, read };
}
