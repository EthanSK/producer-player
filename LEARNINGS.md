# Learnings

Per-repo institutional memory for fixes. Every entry below is a real bug we hit + how we solved it. Check this file BEFORE attempting a same-looking fix.

Maintained by the `learnings` skill — see `~/.claude/skills/learnings/skill.md`.

## Format

Each entry looks like:

```
---
**Date:** YYYY-MM-DDTHH:MM:SSZ
**Trigger:** <voice N / message snippet / null>
**Symptom:** <what was visible>
**Root cause:** <what we actually found>
**Fix:** <file:line + short prose + commit SHA>
**Guard:** <test / lint / watchdog / comment that prevents regression — or 'none'>
---
```

## Entries

(newest first)

---
**Date:** 2026-12-18T19:26:30Z
**Trigger:** 3.357 clean album playback
**Symptom:** A fully preloaded album could pass the autoplay timing test while adding 18.7 to 37.3 ms of silence at each join.
**Root cause:** Preloading the next file still left the renderer waiting for the end event to start it. Scheduling a manual start at the current time could miss one render block and overlap the first join.
**Fix:** In apps/renderer/src/albumTransport.ts, start manual playback slightly ahead on the audio clock, then schedule the next eligible buffer at the exact frame boundary. Keep queue selection in App.tsx, discard obsolete starts when state changes and retain streaming for unprepared files.
**Commit:** 9725f7b3 and 6d87f36f
**Guard:** The clean album test in gapless-playback-performance.spec.ts compares both channels after volume with every authored frame, including deliberate silence. albumTransport.test.ts covers delayed starts, seek, repeat, cancellation and stale exports.
---

---
**Date:** 2026-11-17
**Symptom:** A desktop Codex model can be missing from the standalone CLI even when both are installed on the same Mac.
**Root cause:** The Homebrew 0.145.0 binary listed two older models, while the current desktop launcher listed eight, including GPT-6.2 Sol.
**Fix:** Discover the catalogue from each standard available CLI and launch the selected model with the CLI that listed it. Preserve custom CLI launchers and saved model IDs.
**Guard:** The Agent Chat settings test serves a fixture catalogue and checks that visible and hidden entries receive the expected treatment.
---

---
**Date:** 2026-11-05T19:25:00Z
**Trigger:** Repair Producer Player updates and verify the effect on existing users.
**Symptom:** The public latest release v3.339 contained Windows/Linux downloads but no Mac ZIP or latest-mac.yml; the normal Mac feed URL returned HTTP 404.
**Root cause:** Locked app-builder-lib 26.8.1 created a temporary Keychain with a random unlock password, then incorrectly used the certificate export password for security set-key-partition-list. Upstream PR #10101 fixes that distinction. The publication job ran despite the Mac failure and required only Linux files, moving GitHub's shared latest pointer to an incomplete release.
**Fix:** Pin electron-builder 26.16.1 and its lockfile, require every platform build to succeed, verify Mac signing and stapled notarization, and run scripts/check-release-artifacts.mjs before publishing. Keep per-platform signing credentials scoped to the Mac build. Report the first actual failed step instead of diagnosing every Mac error as an Apple agreement issue.
**Guard:** Ten publication-gate tests run on the Mac Mini, covering complete releases, the observed v3.339 asset-list fixture, missing feeds, empty files, stale metadata and wrong Mac download paths. The release workflow runs these tests before building and validates the actual platform artifacts before publishing. No playback or user-state source changed.
---

---
**Date:** 2026-07-29T18:30:00Z
**Trigger:** Ethan production report immediately after v3.337: opening Version History showed only the current export until latest-track LUFS warmup finished
**Symptom:** The selected track's older version rows, filenames, dates, and sizes were hidden for seconds even though only their LUFS/sample-rate analysis needed to remain deferred.
**Root cause:** v3.337 gated the renderer's `loadSongVersionHistory` metadata request behind the visible latest-track LUFS queue. The domain service then compounded the delay by waiting for auto-organization before broadcasting the already-read history metadata. Once that coupling was removed, the earlier snapshot exposed a selected-panel race: the shared session cache could become ready while the panel stayed on `Loading`. The two-phase current-track pass also decoded ebur128 twice because its full-enrichment follow-up repeated the loudness pass.
**Fix:** Keep two explicit lanes. Request selected-song version-history structure immediately and broadcast its readdir/stat snapshot before auto-organization completes. After an organization move, re-read only the selected song so row action paths remain valid without eagerly loading every other song's archive, and bound revision retries. Independently keep archived measured analysis behind visible latest-track LUFS warmup at BACKGROUND priority. History rows render neutral em dashes until their later analysis arrives; no analysis is started merely to show the rows. Make the selected panel react to its exact shared-cache entry and request enrichment when its LUFS-only entry is incomplete. Make Phase 2 enrichment-only so it merges sample-peak/format/BPM data into Phase 1 LUFS without a second ebur128 decode or a dedupe race that can overwrite LUFS with nulls. Interrupted warmup attempts stay pending and retry with a capped exponential backoff instead of becoming a synthetic terminal error that opens the archived-analysis gate or an unbounded retry loop.
**Commit:** this change (target v3.338)
**Guard:** `bg-tasks-visible-tracks.spec.ts` requires all three history rows within 1.5 seconds while visible LUFS is still incomplete, requires archived LUFS cells to remain neutral, and proves no BACKGROUND analysis was queued. The multi-song domain integration test blocks auto-organization, requires the complete selected-song metadata snapshot to emit first, then performs a real archived-newer-version promotion, verifies every published action path exists, and keeps the other song's history cold. `track-switch-cache.spec.ts` covers the selected-panel/cache synchronization and asserts that all visible current rows retain ready LUFS and become fully enriched after pause.
---

---
**Date:** 2026-07-29T17:10:19Z
**Trigger:** Ethan report: top-level tracks still take too long to leave Loading after the v3.336 lazy version-history fix
**Symptom:** On cold launch, the first few main-row LUFS values appeared, then the remaining current tracks could stay on Loading for as long as playback continued; one archived Barber Smith version also analyzed alongside the top-level warmup.
**Root cause:** v3.336 made the filesystem snapshot latest-only, but the renderer immediately loaded the selected song's `old/` history before top-level LUFS settled, allowing selected/history effects to see archived versions early. Independently, v3.325 deliberately suspended every nonessential ffmpeg job during audible playback, so the production v3.336 log showed top-level progress stop from 17:43:01 to 17:43:40 while Ethan listened. Snapshot broadcasts also restarted the warmup effect because its dependency list contained newly allocated version arrays, and both domain/renderer "latest" selection trusted mtime across top-level plus `old/`, so a touched/copied archive could replace the current row.
**Fix:** Give visible top-level versions an explicit first phase: run one sequential, below-normal-priority, single-threaded ebur128-only pass (LUFS/LRA/true peak plus input duration) even during established playback, while still honoring the playback settle window. Request selected-song history metadata immediately, but do not enqueue archived measured analysis until every visible latest row has a cache result or terminal error; then full volumedetect/ffprobe enrichment fills every visible current version while paused, followed by hidden-library latest tracks. Pin active/latest and organizer chronology to version number while preferring non-`old/` exports, key the warmup effect by stable analysis strings instead of array identities, make status writes idempotent, use bounded retry for interrupted rows, render a fresh null-LUFS result as `No LUFS`, and show the inspector's current phase in its loading copy. Session-only analysis caching remains unchanged.
**Commit:** this change (target v3.337)
**Guard:** `bg-tasks-visible-tracks.spec.ts` requires a newly detected visible export to finish LUFS while playback remains active and keeps history analysis behind all visible rows. `latestTrackWarmup.test.ts` pins terminal gating, `masteringAnalysisCache.test.ts` pins readable first-pass versus full-enrichment semantics, and the domain integration test pins top-level selection against a newer-mtime archived copy. Electron E2E launches use Chromium's `--mute-audio` switch so real media time and events remain testable without sending tones to the developer's speakers.
---

---
**Date:** 2026-07-12T20:12:00Z
**Trigger:** Ethan live report immediately after installing v3.326: Café Lool stuttered and restarted two or three times at its opening
**Symptom:** The Amazone → Café Lool autoplay handoff began successfully, then Café visibly/audibly jumped back and cycled through buffering several times about 2.5 seconds into the song.
**Root cause:** The production renderer ring buffer proved that Café reached `playing` at 19:56:31.374Z, then received three `handleSeek` calls at 19:56:33.827/33.842/34.005Z. Every redundant `audio.currentTime = 0` forced Chromium through `waiting → canplay → playing`. The checklist composer intentionally applies a three-second “just heard it” lookback on the first typed character; inside a new track's three-second settle window that clamps to 0:00 and restarts the intro. `checklistDraftTextRef` was updated only by a post-render effect, so React-batched rapid keystrokes each still observed an empty draft and repeated the seek. v3.326 additionally forced a plug-in processing generation reset on every seek, making the duplicate cycle more severe on Café's enabled Nectar chain. Background version-history work was not the cause: it remained deferred through the audible transition and resumed only after pause.
**Fix:** Checklist typing still captures its lookback timestamp, but cannot synchronize the audible playhead during the protected handoff settle window. The draft ref now updates synchronously in the input event so only the empty→non-empty transition can request lookback. All seeks now reject effectively identical `currentTime` assignments before Chromium buffering or plug-in generation reset, and playback events record seek origin/from/to for future diagnosis.
**Commit:** this change (shipped as v3.327)
**Guard:** `playbackHandoff.test.ts` pins settle-window suppression and redundant-seek rejection. `checklist-playback-workflow.spec.ts` adds a remote `@smoke` reproduction with a natural two-track autoplay handoff plus three React-batched first keystrokes; it requires monotonic playback, exactly one capture-only event, zero checklist seeks, zero seek route resets, and zero post-start `waiting` events.
---

---
**Date:** 2026-07-12T19:30:00Z
**Trigger:** Ethan report: The Amazone → Café Lool clicks/stutters about 1–2 seconds after the new song begins
**Symptom:** Album playback could begin cleanly, then click or glitch shortly after a natural track transition; Café Lool reproduced it most reliably.
**Root cause:** Production timing traces showed three jobs converging on the new track's opening: (1) Café Lool is the only album song with an enabled iZotope Nectar insert, and selecting plugin-free songs globally unloaded that instance; returning to Café cold-loaded Nectar after audio was already audible, then `onPluginInstanceLoaded` changed React state and disconnected/reconnected the Web Audio graph. The renderer also built a process chain before the instance was actually loaded because `requireLoaded` was omitted. (2) `AnalysisQueue.enqueue` created an externally returned Promise plus a hidden keyed-dedupe Promise and rejected both, producing one uncaught AbortError per cancelled version-history job at the handoff. (3) the hidden next-track `<audio>` decoder always started 900 ms into every song, even when the following file was not needed for minutes. Version-history analysis also fanned every version out concurrently, album-duration/reference probes resumed after a fixed settle timeout during audible playback, and the v3.319 new-export exception still allowed ffmpeg while music played.
**Fix:** Native plugin instances are now owned/reconciled per song and prewarmed sequentially while idle; chain reads do not implicitly cold-load; playback waits for an already-started native prewarm; persisted state is restored before the loaded event; and one stable plugin bridge routes only fully loaded chains at source/pause boundaries, discards stale blocks on source/repeat/seek boundaries, and fades the first asynchronous wet block. AnalysisQueue stores/returns one keyed Promise. Version history is serial. Long-track media preload waits until the final 15 seconds (short interludes retain early preload). Album-duration, auto-reference, latest-export, and other nonessential probes wait for pause and abort/retry if playback starts.
**Commit:** this change (shipped as v3.325)
**Guard:** `audioAnalysisQueue.test.ts` pins exact Promise identity and single rejection ownership; `plugin-host-service.test.cjs` pins cross-song retention, same-song pruning, and state-before-ready ordering; `playbackHandoff.test.ts` pins long-track closing-window vs short-track preload timing; playback-priority E2E now requires new-export LUFS work to remain Loading until pause.
---

---
**Date:** 2026-06-28T00:26:26Z
**Trigger:** MBP-CC bridge relay 2026-06-28, cafe lool stuck processing/inspector unload
**Symptom:** Track 'cafe lool' stuck 'processing' repeating over and over; all tracks stuck loading/'unloading' in the inspector during playback
**Root cause:** BPM-only metadata refresh branch (inspector dispatch ~8669 + warmup dispatch ~9310 in App.tsx) exited via 'if (!metadata) return' when runNonEssentialAudioAnalysisWhenIdle returned null (idle-window wait cancelled — happens constantly during playback as the effect re-runs and flips cancelled), WITHOUT setting the once-per-session guard masteringCacheBpmRefreshedVersionIdsRef. isMasteringCacheEntryMissingBpm returns true FOREVER for an .als-linked entry whose bpm settled to null (v3.314 null+.als rule re-flags it every render), so the in-memory session guard was the only thing bounding re-dispatch; bypassing it on every cancellation caused an unbounded re-probe loop.
**Fix:** Claim the once-per-session BPM-refresh slot (masteringCacheBpmRefreshedVersionIdsRef.current.add(version.id)) BEFORE awaiting the probe in BOTH dispatch sites, so a cancelled/aborted probe defers to next session instead of re-dispatching. Enforces intended at-most-once-per-session BPM retry; useRef resets next launch so genuinely-missing BPM retries then.
**Commit:** a0e2f73
**Guard:** apps/renderer/src/masteringAnalysisCache.test.ts tripwire 'keeps flagging an .als-linked null-BPM entry as missing on every call (cafe lool loop tripwire)' pins the permanent-missing contract that makes the App.tsx session guard load-bearing; thorough inline comments at both fix sites
---

---
**Date:** 2026-06-22T00:35:00Z
**Trigger:** Ethan Telegram screenshot (Inspector Version History buttons clipped: "Open in Find...")
**Symptom:** In the compact inline Inspector (310px right column), Version History action buttons extended past the right edge of the panel. Because `.panel` has `overflow: hidden`, the visible labels were chopped at the window edge even though the buttons themselves still existed in the DOM.
**Root cause:** `.version-list` was a CSS grid with an implicit auto column. That implicit track sized from the version rows' max-content width (long album-style filenames plus the fixed-width action column), so the entire `.version-row` became wider than the inspector card/panel. The row's right side then overflowed into the panel clip area.
**Fix:** `apps/renderer/src/styles.css`: pin `.version-list` to `grid-template-columns: minmax(0, 1fr)` and keep `.version-row { min-width: 0 }` so the row flex layout must fit inside the compact panel instead of asking the grid for more horizontal space.
**Commit:** this change (shipped as v3.315)
**Guard:** `apps/e2e/src/inspector-floating-tooltip.spec.ts` smoke test `version action buttons stay inside the compact inline inspector` opens a 1360x820 Electron window with long `EngineeringAlignmentClipGuard` filenames and asserts Cue / Use as reference / Open in Finder all fit inside the inspector panel.
---

---
**Date:** 2026-06-12T11:43:34Z
**Trigger:** voice 7426 (ship) / voice 7421 (diagnosis)
**Symptom:** Residual crackle when rapidly switching tracks (A<->B<->A) during playback or on long/large files, at v3.299 — after prior multi-threading fixes (worker analysis v3.240, 15ms crossfade, deferred kickoff) the LAST main-thread starvation source remained
**Root cause:** extractTransferableChannels (trackAnalysisClient.ts) did a full copy.set(source) memcpy of EVERY audio channel (~170MB for a 4-min stereo 44.1k track) on the RENDERER MAIN THREAD before transferring buffers to the analysis worker. That synchronous memcpy starved WebAudio's high-res render scheduling during the deferred analysis window -> crackle.
**Fix:** Zero-copy worker handoff: transfer getChannelData()'s underlying ArrayBuffer DIRECTLY (in the postMessage transfer list) instead of copy.set-ing into a fresh Float32Array. Detach-safety verified: the AudioBuffer + its AudioContext are discarded/close()'d immediately after analyzeAudioBufferInWorker returns (audioAnalysis.ts analyzeTrackFromUrl, sole caller; buffer is a function-local never read post-call, context.close in finally ~L226-231) so detaching the channel buffers is harmless. Correctness guard: zero-copy only when the channel view exactly spans its own ArrayBuffer (byteOffset 0, full length — always true in Chromium WebAudio); else per-channel copy fallback. Eliminates the ~170MB main-thread memcpy. Marks the (c) residual item from the voice-7421 diagnosis as RESOLVED.
**Commit:** b954f75-PR
**Guard:** trackAnalysisClient.test.ts: new 'zero-copy transfer safety (v3.300)' describe block — (1) source-inspection test asserting analyzeTrackFromUrl never reads the AudioBuffer after the worker call (fails if someone adds a post-analysis buffer.getChannelData/numberOfChannels/return buffer), (2) zero-copy correctness test. All 500 renderer tests + typecheck + full build green.
---

---
**Date:** 2026-06-11T22:03:43Z
**Trigger:** voice 7421
**Symptom:** Crackle/glitch in audio when switching tracks during playback (voice 7421, still reported at v3.299 — Ethan hypothesis: LUFS/stats loading competes with audio thread)
**Root cause:** Original root cause (his hypothesis) was CORRECT and already largely fixed across v3.225->v3.237->v3.240->v3.263->v3.296: renderer-main-thread CPU (per-sample analysis loops + decode) starved the audio engine's high-res scheduling during play-start. Already-fixed: (1) measured LUFS/true-peak/bit-depth run in MAIN PROCESS via ffmpeg IPC (window.producerPlayer.analyzeAudioFile) — fully off renderer thread; (2) per-sample JS loops (mono mixdown, peak/RMS, tonal balance, frame loudness, waveform peaks) moved into a dedicated Web Worker in v3.240 (trackAnalysisWorker.ts); (3) splice-click handled by 15ms gain.linearRampToValueAtTime crossfade around audio.src swap (App.tsx commitSourceSwitch ~L10152-10225); (4) analysis kickoff deferred 1250ms (preview) / 900ms (measured) past play-start via startDelayMs (App.tsx L900-902). RESIDUAL main-thread costs that survive on the renderer during the deferred window (can still crackle on rapid A<->B<->A switching or long/large files): (a) fetch(url)+response.arrayBuffer() reads whole file into renderer memory (audioAnalysis.ts L195-200); (b) AudioContext.decodeAudioData promise-resolution + large AudioBuffer alloc touches main (audioAnalysis.ts L207); (c) extractTransferableChannels does a full copy.set(source) memcpy of EVERY channel (~170MB for a 4-min stereo 44.1k track) on the renderer main thread before transferring to the worker (trackAnalysisClient.ts L152-167).
**Fix:** DIAGNOSIS ONLY this pass (no code shipped). Multi-threading is ALREADY the answer and is ALREADY implemented — Ethan hypothesis confirmed but the work is mostly done. Recommended residual fix (contained, low-risk): in trackAnalysisClient.ts extractTransferableChannels, transfer getChannelData()'s underlying ArrayBuffer ZERO-COPY instead of copy.set — the defensive copy exists only to avoid detaching the AudioBuffer, but the AudioBuffer + its AudioContext are discarded/closed immediately after the worker call (audioAnalysis.ts finally L229-231 context.close), so detach-safety is moot. Eliminates the ~170MB main-thread memcpy. Bigger optional win: move fetch+decode off renderer entirely (decode WAV/AIFF PCM in the main process or an OfflineAudioContext path), or skip the preview WebAudio decode for scalar readouts (LUFS already comes from ffmpeg IPC; preview decode only feeds waveform peaks + tonal balance + realtime graph).
**Commit:** n/a-diagnosis-only
**Guard:** Existing: trackAnalysisClient.test.ts (worker fallback), audioAnalysisQueue.test.ts. A zero-copy-transfer change must keep a regression test asserting the AudioBuffer is not read after analyzeAudioBufferInWorker returns.
---

---
**Date:** 2026-05-30T23:56:19Z
**Trigger:** voice 7230
**Symptom:** Bit-depth segment still missing in Inspector after v3.274 LUFS+cache-mirror fixes — Ethan voice 7230 reported it still wasn't showing
**Root cause:** Single-source bit-depth extraction in main.ts relied on ffprobe's bits_per_raw_sample OR bits_per_sample + float-only sample_fmt inference. When all three returned null/0 (edge codec paths, exotic WAV headers, transient ffprobe failures), bit depth was forever null. The v3.272 once-per-session refresh guard then marked the version as 'already-refreshed' so it never retried even on later launches — entire albums permanently capped at sample-rate-only display.
**Fix:** apps/electron/src/bit-depth-fallback.ts (NEW pure module) + apps/electron/src/main.ts (rewired analyzeAudioFile probe). Six-step fallback chain in confidence order: (1) ffprobe bits_per_raw_sample, (2) ffprobe bits_per_sample, (3) ffprobe sample_fmt inference EXTENDED to all int formats (u8/s16/s24/s32/s64 — was only float in v3.269), (4) ffprobe codec_name inference (NEW — pcm_s16le/s24le/s32le/f32le/f64le + alac=24), (5) direct WAV/AIFF/FLAC header parse from first ~64 KiB of file (NEW — non-destructive, metadata-only, single fs.read, no decode), (6) extension-hint short-circuit for known-lossy extensions returns clean null. Each step carries a source tag we log when ANY fallback fires (not when step 1 wins) so we can see in production logs which path is bearing load.
**Commit:** 66a6b90 (shipped as v3.275) + codex-review follow-ups 64aa687 (shipped as v3.276). Follow-ups: (1) reordered chain to make codec_name lossy-detection (step 2a) and PCM-name inference (step 2b) fire BEFORE sample_fmt — was reporting MP3/AAC as 32-bit because their decoders emit fltp frames; (2) added DEFERRED_CODEC_NAMES set with `flac` so codecs whose decoder output sample_fmt doesn't match source depth skip step 3 and drop straight to header parse; (3) WAV parser now requires fmt chunkSize≥16 + validates cbSize≥22 before trusting wValidBitsPerSample; (4) post-Promise.all cancellation check in analyzeAudioFile because readAudioFileHeader is an in-process fs.read with no SIGKILL hookup; (5) tightened telemetry log gate to also exclude 'ffprobe-bits-per-sample' (the common pcm_s16le case) so steady-state PCM doesn't spam logs.
**Guard:** 62 node:test cases in apps/electron/test/bit-depth-fallback.test.cjs covering every step + every header format + the orchestrator's full chain ordering + 8 dedicated codex-fix regressions (mp3/aac/opus with fltp, pcm_s24le with s32 sample_fmt, alac with fltp, flac defers to header, WAVE_FORMAT_EXTENSIBLE cbSize=0 fallback, fmt chunkSize<16 rejection). Tests include the Ethan thedrums case (s16/16-bit WAV via step 2), pure-codec_name resolution, header-only fallback when ffprobe fails entirely, and the lossy short-circuit. Synthetic WAV/AIFF/FLAC headers are byte-constructed in the test so we cover RIFX/RF64/WAVE_FORMAT_EXTENSIBLE/AIFC/FLAC-STREAMINFO edge cases without real fixtures. Telemetry log entry on every non-trivial fallback gives runtime visibility.
---

---
**Date:** 2026-05-30T21:38:23Z
**Trigger:** Ethan voice 7225 (2026-05-30)
**Symptom:** Every main-list-row LUFS column showed 'Loading' indefinitely after installing v3.270/v3.271; bit-depth still missing in inspector
**Root cause:** v3.270 tightened isMasteringCacheEntryFresh to invalidate entries with bitDepth=null on lossless sources. But the SAME freshness check gates LUFS display at App.tsx:18519 (activeSongIntegratedLufsStatus), so every fresh entry with missing bit-depth had its valid integratedLufs HIDDEN and flipped to status='loading'. With ~71 album entries needing re-analysis sequentially via NEIGHBOR-priority queue, LUFS appeared stuck. Worse: if any re-analysis returned bitDepth=null (ffprobe failure / weird WAV header), the new entry would immediately fail freshness again → infinite re-analysis loop.
**Fix:** Decoupled the two concerns. isMasteringCacheEntryFresh reverts to schema+cacheKey only (LUFS reads use cached value instantly). New isMasteringCacheEntryMissingBitDepth predicate flags entries needing bit-depth refresh — drives DISPATCH only, never gates READS. Inspector dispatch (App.tsx:7565) and warmup dispatch (App.tsx:8060) check both — full re-analysis when not fresh, background-only refresh when fresh-but-missing-bit-depth (keeps row at 'ready'/'fresh' state, no Loading flash). Two codex-review follow-ups: (b4fa5c8) inspector dispatch ALSO mirrors the fresh measured analysis into masteringCacheByVersionId via upsertMasteringCacheEntry so the sample-rate text formatter (which reads the global cache first and `continue`s on a hit) sees the filled-in bit-depth; added masteringCacheBitDepthRefreshedVersionIdsRef once-per-session guard to prevent infinite re-dispatch if ffprobe returns bitDepth=null again on retry. (c9c7ca3) inspector skip-when-ready-or-loading guard was widened to skip-when-loading OR (ready AND !isMissingBitDepth) so already-hydrated rows still get the bit-depth refresh; the once-per-session mark moved into a `probeYieldedResult` boolean set true ONLY on success or genuine error — AbortError returns leave it false so requeued retries still get a shot.
**Commit:** 220031d (+ follow-ups b4fa5c8, c9c7ca3 — shipped as v3.272 → v3.273 → v3.274)
**Guard:** 10 vitest cases in masteringAnalysisCache.test.ts asserting (a) bitDepth=null on PCM/lossless sources STAYS FRESH (so LUFS renders) and (b) the new isMasteringCacheEntryMissingBitDepth predicate flags exactly those cases for refresh. Also covers the non-fresh entry case where the bit-depth signal must NOT fire (would double-dispatch). Effect-level coverage of the cache-mirror upsert + once-per-session guard is gap — would need an App-render harness; lower priority because the unit predicates pin the load-bearing decisions.
---

---
**Date:** 2026-05-30T21:32:38Z
**Trigger:** Ethan voice 7223 (2026-05-30)
**Symptom:** PP Check for Updates returned no updates on v3.270 install
**Root cause:** PP IS on the latest published release (v3.270 is current). electron-updater correctly reports 'up to date'. The appcast.xml 404 on GitHub Pages is a red herring — PP uses electron-updater with provider='github' (reads latest-mac.yml from GH release directly), not Sparkle/appcast.
**Fix:** Patch-bumped 3.270.0 → 3.271.0 + pushed. Auto-release-on-push workflow then publishes v3.271, which the v3.270 install will see on next Check for Updates click.
**Commit:** 80f9972
**Guard:** n/a — this isn't a code bug, just user expectation of finding updates when already on latest. Doc note: PP DOES NOT use appcast.xml; provider is 'github' in apps/electron/src/main.ts:1605-1609.
---

---
**Date:** 2026-05-29T21:46:20Z
**Trigger:** Ethan voice 7213 (2026-05-29)
**Symptom:** Inspector bit-depth segment wrapped onto a new line below 'Sample rate:' instead of staying inline; cached entries with bitDepth=null at schemaVersion=2 never re-analysed
**Root cause:** 1) .version-row left column had no flex rules so the middle-dot · was a soft wrap point in the constrained intrinsic width. 2) isMasteringCacheEntryFresh only checked schemaVersion+cacheKey — entries written mid-install at schema=2 with bitDepth=null were trusted as fresh.
**Fix:** 1) .version-row > div:first-child { flex: 1 1 auto; min-width: 0 } + white-space: nowrap on the sample-rate/integrated-lufs <p>. 2) Tightened isMasteringCacheEntryFresh: if bitDepth is null AND sampleFormat is PCM (s16/s24/s32/flt/dbl) OR file extension is lossless (wav/aiff/flac/alac), force re-analysis. mp3/m4a with null bitDepth stays fresh.
**Commit:** 6a03a17
**Guard:** 6 vitest regression cases in masteringAnalysisCache.test.ts covering null-bitDepth × {PCM sampleFormat, planar fltp, null+lossless ext, null+lossy ext, concrete bitDepth}
---

---
**Date:** 2026-05-29T20:42:10Z
**Trigger:** Ethan voice 7199 (2026-05-29): floating selection → Add to chat feature
**Symptom:** Adding a portalled selection tooltip into a panel with overflow:auto needed a forwardRef handle on the existing composer
**Root cause:** AgentComposer owned its own text state; lifting all text up would touch mic/auto-resize/send paths
**Fix:** Convert AgentComposer to forwardRef<AgentComposerHandle, Props> + useImperativeHandle exposing only appendQuotedSelection(text). Parent calls handle.appendQuotedSelection on tooltip click. Pure-logic helpers (trim, blockquote, position math) live in agentChatSelection.ts with 27 vitest unit tests.
**Commit:** 97c2365
**Guard:** agentChatSelection.test.ts pins the helpers (truncate cap, blockquote format, append-no-overwrite, tooltip position math incl. viewport-edge + container clamp)
---

## 2026-11-05 — Website downloads follow the published release

The site previously read source `site/version.json` and constructed versioned
files under GitHub latest. A failed release therefore broke website buttons
even when the stable aliases worked. The website now reads the public latest
release and uses its exact three versioned asset URLs; offline, rate-limited or
partial responses retain the stable aliases. CI and Pages test the actual
script against the complete v3.338 and observed incomplete v3.339 metadata.
Recheck exact-source CI immediately before draft promotion as well as before
packaging, and serialize release workflows so an older build cannot finish
after a newer one and move latest backwards.

## 2026-11-05 — Interrupted analysis runs must not complete their retries

Linux smoke failures stalled real clicks in Mastering while the Electron main
process stayed responsive. Paused-renderer precise coverage showed over 10,000
selected-analysis completions/upserts, not an oversized canvas. AnalysisQueue
released and immediately cloned an interrupted task for retry, but a late
success from the old run still resolved their shared caller promise. A partial
loudness result could then be reused repeatedly while the actual retry waited
for its start timer, starving rendering. The settlement guard now ignores runs
whose slot was already released for preemption. The retry keeps ownership of
completion and deduplication. A deterministic regression failed on the old
code and passed after this change; all 57 queue cases passed. A second case
covers a late result arriving after the retry and a newer same-key request.
Keep production timing and native pointer assertions; remove temporary CDP
profiling after diagnosis rather than hiding the failed click behind retries.
