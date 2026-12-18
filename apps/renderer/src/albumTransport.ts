// App uses one playhead for clean albums and streamed playback. Preloading a
// URL alone still waited for the UI between songs. Feed decoded samples into
// the existing gain and meters with no extra effects or output path.
// Found and fixed by GPT-6.3 Astra. — GPT-6.3 Astra
export class AlbumTransport extends EventTarget {
  readonly media = new Audio();
  private output: GainNode | null = null;
  private current: Clip | null = null;
  private voice: Voice | null = null;
  private future: Voice | null = null;
  private pending: AbortController | null = null;
  private next: { key: string; controller: AbortController; ready: Promise<boolean> } | null = null;
  private nextClip: Clip | null = null;
  private decoding = false;
  private position = 0;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private repeating = false;
  private source = '';

  constructor() {
    super();
    this.media.preload = 'auto';
    for (const type of ['timeupdate', 'loadedmetadata', 'loadstart', 'canplay', 'play',
      'playing', 'pause', 'ended', 'error', 'stalled', 'waiting', 'emptied', 'abort']) {
      this.media.addEventListener(type, () => {
        if (!this.current && !this.pending) this.emit(type);
      });
    }
  }

  connect(output: GainNode): void {
    this.output = output;
  }

  get clocked(): boolean { return this.current !== null; }
  get nextKey(): string | undefined { return this.next?.key; }
  get src(): string { return this.source; }
  get currentSrc(): string { return this.current?.url ?? this.media.currentSrc; }
  get networkState(): number { return this.media.networkState; }
  get error(): MediaError | null { return this.media.error; }
  get readyState(): number { return this.current ? HTMLMediaElement.HAVE_ENOUGH_DATA : this.media.readyState; }
  get duration(): number { return this.current?.buffer.duration ?? this.media.duration; }
  get paused(): boolean { return this.current ? !this.voice : this.media.paused; }
  get ended(): boolean { return this.current ? this.paused && this.position >= this.duration : this.media.ended; }
  set volume(value: number) { this.media.volume = value; }

  private emit(name: string): void { this.dispatchEvent(new Event(name)); }

  get currentTime(): number {
    if (!this.current) return this.media.currentTime;
    if (!this.voice) return this.position;
    const { sampleRate, length } = this.current.buffer;
    const elapsed = Math.max(Math.round(this.position * sampleRate),
      Math.round((this.voice.node.context.currentTime - this.voice.start) * sampleRate));
    return (this.repeating ? elapsed % length : Math.min(elapsed, length)) / sampleRate;
  }

  set currentTime(seconds: number) {
    if (!this.current) {
      this.media.currentTime = seconds;
      return;
    }
    const rate = this.current.buffer.sampleRate;
    this.position = Math.max(0, Math.min(Math.round(seconds * rate) / rate, this.duration));
    if (this.voice) {
      this.stopVoices();
      this.begin();
    }
    this.emit('timeupdate');
  }

  setRepeatOne(repeat: boolean): void {
    if (this.repeating === repeat) return;
    this.repeating = repeat;
    if (this.voice) {
      this.voice.node.loop = repeat;
      if (!repeat) {
        // Leave the clock anchored to the actual start, even during the
        // short lead before the first sample. Only skip whole loops. — GPT-6.3 Astra
        const { sampleRate, length } = this.voice.clip.buffer;
        const elapsed = Math.round((this.voice.node.context.currentTime - this.voice.start) * sampleRate);
        const loops = Math.floor(elapsed / length);
        if (loops > 0) {
          this.voice.start += loops * length / sampleRate;
          this.position = 0;
        }
      }
      this.scheduleNext();
    }
  }

  setSource(url: string, useClock: boolean, duration: number | null, key?: string): void {
    // A long file streams, but the next ordinary song can still be ready in
    // memory. Keep the rest of the album eligible for precise joins. — GPT-6.3 Astra
    const prepared = key && this.nextKey === key && this.nextClip?.url === url ? this.nextClip : null;
    this.clear();
    this.source = url;
    if (!useClock || !this.output) {
      this.stream();
      return;
    }
    const controller = this.pending = new AbortController();
    this.emit('loadstart');
    const ready = prepared ? Promise.resolve(prepared) : this.decode(url, duration, controller.signal);
    void ready.then((clip) => {
      if (this.pending !== controller) return;
      this.pending = null;
      if (!clip) {
        this.stream();
        return;
      }
      this.current = clip;
      this.emit('loadedmetadata');
      this.emit('canplay');
    });
  }

  private stream(): void {
    this.media.src = this.source;
    this.media.load();
  }

  load(): void {
    if (!this.current && !this.pending && this.source) this.media.load();
  }

  clear(): void {
    this.pending?.abort();
    this.pending = null;
    this.clearNext();
    this.stopVoices();
    this.source = '';
    this.current = null;
    this.position = 0;
    if (this.media.hasAttribute('src')) {
      this.media.pause();
      this.media.removeAttribute('src');
      this.media.load();
    }
  }

  async play(): Promise<void> {
    if (!this.current) {
      if (!this.pending) await this.media.play();
      return;
    }
    if (this.voice || this.future) return;
    if (this.ended) this.position = 0;
    this.begin();
    this.started();
  }

  private started(): void {
    this.emit('play');
    this.emit('playing');
  }

  pause(): void {
    if (!this.current) {
      this.media.pause();
      return;
    }
    if (!this.voice && !this.future) return;
    this.position = this.currentTime;
    this.stopVoices();
    this.emit('timeupdate');
    this.emit('pause');
  }

  private begin(): void {
    if (!this.current || !this.output) return;
    this.voice = this.start(this.current, null, this.position);
    this.scheduleNext();
    this.trackPosition();
  }

  private trackPosition(): void {
    // UI notifications only. No timer, React render or play() promise times the join.
    this.ticker = setInterval(() => this.emit('timeupdate'), 250);
  }

  private start(clip: Clip, scheduled: number | null, offset = 0): Voice {
    const output = this.output!;
    const node = output.context.createBufferSource();
    node.buffer = clip.buffer;
    node.loop = this.repeating;
    node.connect(output);
    // The render thread can advance a block between reading currentTime
    // and starting a node. Give manual play, resume and seek 10 ms of lead
    // after connecting. Subsequent songs keep their exact sample boundary.
    // Found and fixed by GPT-6.3 Astra. — GPT-6.3 Astra
    const rate = output.context.sampleRate;
    const when = scheduled ?? (Math.round(output.context.currentTime * rate) + Math.ceil(rate * 0.01)) / rate;
    const voice = { node, start: when - offset, clip, finished: false };
    node.onended = () => {
      node.disconnect();
      voice.finished = true;
      this.finish(voice);
    };
    node.start(when, offset);
    return voice;
  }

  private finish(voice: Voice): void {
    if (this.voice !== voice) return;
    this.voice = null;
    this.stopTicker();
    this.position = voice.clip.buffer.duration;
    this.emit('timeupdate');
    if (!this.future) this.emit('pause');
    this.emit('ended');
  }

  private stopTicker(): void {
    if (this.ticker !== null) clearInterval(this.ticker);
    this.ticker = null;
  }

  private stop(voice: Voice | null): void {
    if (!voice) return;
    voice.node.onended = null;
    voice.node.stop();
    voice.node.disconnect();
  }

  private stopVoices(): void {
    this.stopTicker();
    this.stop(this.voice);
    this.stop(this.future);
    this.voice = this.future = null;
  }

  clearNext(): void {
    this.next?.controller.abort();
    this.next = null;
    this.nextClip = null;
    this.stop(this.future);
    this.future = null;
  }

  async prepareNext(key: string, url: string, duration: number | null): Promise<boolean> {
    if (!this.source || !this.output || this.pending || this.repeating) return false;
    if (this.next?.key === key) return this.next.ready;
    this.clearNext();
    const controller = new AbortController();
    const ready = this.decode(url, duration, controller.signal).then((clip) => {
      if (controller.signal.aborted || !clip) return false;
      this.nextClip = clip;
      this.scheduleNext();
      return true;
    });
    this.next = { key, controller, ready };
    return ready;
  }

  private scheduleNext(): void {
    this.stop(this.future);
    this.future = null;
    const clip = this.nextClip;
    if (!clip || !this.voice || this.repeating) return;
    const rate = this.voice.node.context.sampleRate;
    const when = (Math.round(this.voice.start * rate) + this.voice.clip.buffer.length) / rate;
    if (when <= this.voice.node.context.currentTime) return;
    // Ethan judges gaps against the exported album. Start at the next sample,
    // including any silence in the files, without a fade or an early cut.
    // Found and fixed by GPT-6.3 Astra. — GPT-6.3 Astra
    this.future = this.start(clip, when);
  }

  // Only the authoritative queue may adopt a scheduled song. UI bookkeeping
  // catches up to the audio clock and must never restart its intro. — GPT-6.3 Astra
  adopt(key: string, url: string): boolean {
    if (!this.ended || !this.future || this.nextKey !== key || this.future.clip.url !== url) return false;
    this.voice = this.future;
    this.future = null;
    this.next = null;
    this.nextClip = null;
    this.current = this.voice.clip;
    this.position = 0;
    this.source = url;
    this.trackPosition();
    const voice = this.voice;
    // A short interlude can finish before the queue paints its title.
    // Deliver events only once the matching song owns the UI. — GPT-6.3 Astra
    queueMicrotask(() => {
      if (this.voice !== voice) return;
      this.started();
      if (voice.finished) this.finish(voice);
    });
    return true;
  }

  private async decode(url: string, duration: number | null, cancel: AbortSignal): Promise<Clip | null> {
    if (!this.output || this.decoding) return null;
    const context = this.output.context as AudioContext;
    // Leave half the existing load budget for streaming if the file is slow.
    // Aborting a fetch is immediate. Native decoding can't be interrupted, so
    // a rapid series of skips must never queue a pile of full songs. — GPT-6.3 Astra
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(PLAYBACK_LOAD_TIMEOUT_MS / 2)]);
    const read = async (): Promise<Clip | null> => {
      const seconds = duration ?? await probeDurationFromUrl(url, signal);
      if (!seconds || seconds * context.sampleRate * 8 > MAX_CLIP_BYTES) return null;
      const response = await fetch(url, { signal });
      const size = Number(response.headers.get('Content-Length'));
      if (!response.ok || !(size > 0 && size <= MAX_CLIP_BYTES)) {
        await response.body?.cancel();
        return null;
      }
      const bytes = await response.arrayBuffer();
      if (signal.aborted || this.decoding || bytes.byteLength > MAX_CLIP_BYTES) return null;
      this.decoding = true;
      try {
        const buffer = await context.decodeAudioData(bytes);
        if (signal.aborted || !buffer.length || buffer.numberOfChannels > 2 ||
            buffer.length * buffer.numberOfChannels * 4 > MAX_CLIP_BYTES) return null;
        return { url, buffer };
      } finally {
        this.decoding = false;
      }
    };
    const aborted = new Promise<null>((resolve) =>
      signal.addEventListener('abort', () => resolve(null), { once: true }));
    return Promise.race([read(), aborted]).catch(() => null);
  }
}

type Clip = { url: string; buffer: AudioBuffer };
type Voice = { node: AudioBufferSourceNode; start: number; clip: Clip; finished: boolean };

export const PLAYBACK_LOAD_TIMEOUT_MS = 4500;
// Keep at most the current song and its successor. Longer sessions and
// unsupported files still play through the streaming element. — GPT-6.3 Astra
const MAX_CLIP_BYTES = 192 * 1024 * 1024;

export function probeDurationFromUrl(url: string, signal: AbortSignal): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const probe = new Audio();
    probe.preload = 'metadata';
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      probe.onloadedmetadata = null;
      probe.onerror = null;
      probe.removeAttribute('src');
      probe.load();
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    probe.onloadedmetadata = () => {
      const seconds = probe.duration;
      cleanup();
      resolve(Number.isFinite(seconds) && seconds > 0 ? seconds : null);
    };
    probe.onerror = () => {
      cleanup();
      resolve(null);
    };
    probe.src = url;
  });
}
