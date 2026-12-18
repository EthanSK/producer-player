/*
  pp-audio-host — Producer Player native plugin-host sidecar.

  Phase 3 (v3.42):
    - Adds `open_editor` / `close_editor` JSON-RPC methods. Each opens (or
      closes) a JUCE `AudioProcessorEditor` inside a top-level
      `DocumentWindow` on the JUCE message thread. Editor windows are keyed
      by instanceId and tracked in g_openEditors.
    - When the user closes a window via the OS close button, we emit a
      `{"event":"editor_closed","instanceId":"..."}` JSON line on stdout so
      the renderer can clear its "open" state without the user having to
      click the in-app Edit button again.
    - To keep the JUCE message loop pumping while still reading stdin, the
      REPL was split in two: a background thread owns the blocking
      `std::getline`, and every parsed command is bounced back to the
      message thread via `MessageManager::callAsync`. The main thread pumps
      `MessageManager::runDispatchLoopUntil(20)` slices so Cocoa events
      (clicks, keystrokes, redraws in plugin GUIs) are serviced normally.
    - `shutdown` now flips g_shouldExit from the message thread after
      draining editors/plugins, so destructors run on the same thread that
      created them (mandatory for JUCE/Cocoa safety).

  Phase 2 (v3.41):
    - Implements real `load_plugin` / `unload_plugin` / `process_block` so the
      sidecar can actually instantiate JUCE plugins and run audio through a
      chain. `set_parameter` / `get_parameter` / `get_plugin_state` /
      `set_plugin_state` are wired as real operations too so Phase 3/4 work
      (automation + preset persistence) can plug in without reshaping the
      protocol.
    - The audio callback on the sidecar is NOT driving CoreAudio yet — the
      Electron renderer still owns the output device in Phase 2. Instead the
      sidecar behaves as an on-demand DSP slave: receive a buffer over the
      JSON-RPC channel, run it through the enabled slots in `chain` order,
      return the processed buffer. The transport is stdio JSON lines with
      base64-encoded float32 audio (MVP; shared-memory is a Phase 2.5
      optimization if the IPC cost becomes measurable).

  Instance lifecycle:
    load_plugin   {id, method:"load_plugin", params:{instanceId, pluginPath,
                   format, sampleRate?, blockSize?}}
                  → AudioPluginFormatManager.createPluginInstance, cached in
                    a map keyed by instanceId. Each instance gets
                    prepareToPlay(sampleRate, blockSize) on load.
                  Returns {ok:true, instanceId, reportedLatencySamples,
                           numInputs, numOutputs}.

    unload_plugin {instanceId} → releaseResources(), drop from map.

    process_block {chain:[{instanceId, enabled}], sampleRate?, blockSize?,
                   channels:2, bufferBase64:"<stereo float32 interleaved>"}
                  → Process through enabled slots in order. Disabled or
                    unknown instanceIds are skipped (no-op passthrough).
                    An empty/zero-enabled chain returns the input verbatim.
                  Returns {ok:true, bufferBase64, frames, channels}.

    set_parameter  {instanceId, paramIndex, value (0..1)}
    get_parameter  {instanceId, paramIndex}
    get_plugin_state {instanceId}    → base64 plugin state blob
    set_plugin_state {instanceId, stateBase64}

  Ethan's invariant preserved at the sidecar layer:
    - process_block with an empty chain OR with every slot disabled returns
      the input buffer unchanged (memcpy). Zero DSP, zero allocation beyond
      the response JSON envelope. The renderer's bypass fast-path avoids
      this IPC entirely (that's the real zero-cost path), but even if a
      caller hits us with an empty chain we still pass audio through.

  The JSON parser is intentionally tiny (JUCE's built-in JSON). Each command
  is one line ≤ 16 MiB now (was 64 KiB in Phase 1a) to accommodate audio
  buffers; stdin is re-read as `std::cin` unbuffered so long lines are OK.
*/

#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_core/juce_core.h>

#include <algorithm>
#include <cmath>
#include <iostream>
#include <atomic>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace
{
// ---------------------------------------------------------------------------
// Plugin instance registry — keyed by the renderer-supplied instanceId (a
// stable UUID). We own the JUCE AudioPluginInstance via unique_ptr; on
// unload we call releaseResources() then drop the entry.
// ---------------------------------------------------------------------------

struct LoadedInstance
{
    std::unique_ptr<juce::AudioPluginInstance> plugin;
    double preparedSampleRate = 0.0;
    int preparedBlockSize = 0;
};

std::unordered_map<std::string, LoadedInstance> g_instances;

// ---------------------------------------------------------------------------
// Phase 3 — native plugin-editor windows.
//
// Each open editor is owned by an EditorWindow (a DocumentWindow that wraps
// the plugin's AudioProcessorEditor). We key them by instanceId so the
// renderer can ask us to open/close a specific slot and so that repeated
// open_editor calls idempotently bring an existing window to the front
// instead of leaking a second one.
//
// Everything in this map MUST be created, touched, and destroyed on the
// JUCE message thread. See g_messageThreadId and the callAsync dispatch
// in runRepl() below.
// ---------------------------------------------------------------------------

std::thread::id g_messageThreadId;
void emit (const juce::var& reply);                    // forward
juce::var makeError (const juce::String& message);     // forward
juce::var makeOk();                                    // forward

// Forward-declared so EditorWindow::closeButtonPressed can schedule its own
// destruction via callAsync before the container exists.
static bool eraseOpenEditor (const juce::String& instanceId);

void notifyEditorClosed (const juce::String& instanceId)
{
    juce::DynamicObject::Ptr ev (new juce::DynamicObject());
    ev->setProperty ("event", "editor_closed");
    ev->setProperty ("instanceId", instanceId);
    emit (juce::var (ev.get()));
}

class EditorWindow : public juce::DocumentWindow
{
public:
    EditorWindow (const juce::String& instanceIdIn,
                  juce::AudioProcessorEditor* editor,
                  const juce::String& titleText)
        : juce::DocumentWindow (titleText,
                                juce::Colours::darkgrey,
                                juce::DocumentWindow::closeButton,
                                /* addToDesktop */ true),
          instanceId (instanceIdIn)
    {
        setUsingNativeTitleBar (true);
        setResizable (editor->isResizable(), /*useBottomRightCornerResizer*/ false);
        // DocumentWindow takes ownership of the content component when the
        // deleteWhenRemoved flag is true. The plugin editor is owned by the
        // plugin instance; once the window removes it, JUCE deletes it,
        // which matches how standalone hosts run editors.
        setContentOwned (editor, /*resizeToFit*/ true);
        centreWithSize (getWidth(), getHeight());
        setVisible (true);
        toFront (true);
    }

    void closeButtonPressed() override
    {
        // Capture the id before `this` is destroyed by the erase() below.
        auto id = instanceId;

        // Destroy on the message thread after the current call stack
        // unwinds; deleting the window in the middle of its own callback
        // is a known JUCE footgun.
        juce::MessageManager::callAsync ([id]() {
            if (eraseOpenEditor (id))
                notifyEditorClosed (id);
        });
    }

    juce::String instanceId;
};

std::unordered_map<std::string, std::unique_ptr<EditorWindow>> g_openEditors;

static void bringEditorWindowToFront (EditorWindow& window)
{
    juce::Process::makeForegroundProcess();
    window.setVisible (true);
    window.setAlwaysOnTop (true);
    window.toFront (true);
    window.grabKeyboardFocus();
    window.setAlwaysOnTop (false);
}

static bool eraseOpenEditor (const juce::String& instanceId)
{
    auto it = g_openEditors.find (instanceId.toStdString());
    if (it != g_openEditors.end())
    {
        g_openEditors.erase (it);
        return true;
    }
    return false;
}

juce::var handleOpenEditor (const juce::var& params)
{
    auto* obj = params.getDynamicObject();
    if (! obj) return makeError ("open_editor: params must be object");
    auto instanceId = obj->getProperty ("instanceId").toString();
    if (instanceId.isEmpty())
        return makeError ("open_editor: instanceId is required");

    auto stdId = instanceId.toStdString();
    auto it = g_instances.find (stdId);
    if (it == g_instances.end() || ! it->second.plugin)
        return makeError ("open_editor: unknown instanceId (not loaded)");

    // Idempotent: if already open, just bring it forward and succeed.
    auto existing = g_openEditors.find (stdId);
    if (existing != g_openEditors.end() && existing->second)
    {
        bringEditorWindowToFront (*existing->second);
        juce::DynamicObject::Ptr reply (new juce::DynamicObject());
        reply->setProperty ("ok", true);
        reply->setProperty ("instanceId", instanceId);
        reply->setProperty ("alreadyOpen", true);
        return juce::var (reply.get());
    }

    auto* plugin = it->second.plugin.get();
    auto* editor = plugin->createEditorIfNeeded();
    if (editor == nullptr)
        return makeError ("open_editor: plugin does not expose an editor");

    auto title = plugin->getName();
    auto window = std::make_unique<EditorWindow> (instanceId, editor, title);
    bringEditorWindowToFront (*window);
    g_openEditors.emplace (stdId, std::move (window));

    juce::DynamicObject::Ptr reply (new juce::DynamicObject());
    reply->setProperty ("ok", true);
    reply->setProperty ("instanceId", instanceId);
    reply->setProperty ("alreadyOpen", false);
    return juce::var (reply.get());
}

juce::var handleCloseEditor (const juce::var& params)
{
    auto* obj = params.getDynamicObject();
    if (! obj) return makeError ("close_editor: params must be object");
    auto instanceId = obj->getProperty ("instanceId").toString();
    if (instanceId.isEmpty())
        return makeError ("close_editor: instanceId is required");
    auto stdId = instanceId.toStdString();
    auto it = g_openEditors.find (stdId);
    bool wasOpen = (it != g_openEditors.end());
    if (wasOpen)
        g_openEditors.erase (it);

    juce::DynamicObject::Ptr reply (new juce::DynamicObject());
    reply->setProperty ("ok", true);
    reply->setProperty ("instanceId", instanceId);
    reply->setProperty ("wasOpen", wasOpen);
    return juce::var (reply.get());
}

// Called when a plugin is being unloaded — close its editor first so we
// don't end up with a window pointing at a destroyed AudioProcessor.
void closeEditorForInstanceIfOpen (const std::string& stdId)
{
    auto it = g_openEditors.find (stdId);
    if (it == g_openEditors.end()) return;
    juce::String idCopy (it->first);
    g_openEditors.erase (it);
    notifyEditorClosed (idCopy);
}

void closeAllEditorsAndReleasePlugins()
{
    for (auto it = g_openEditors.begin(); it != g_openEditors.end(); )
    {
        auto idCopy = juce::String (it->first);
        it = g_openEditors.erase (it);
        notifyEditorClosed (idCopy);
    }

    for (auto& kv : g_instances)
        if (kv.second.plugin) kv.second.plugin->releaseResources();
    g_instances.clear();
}

// Lazily-constructed plugin format manager. Owning it globally means we
// don't re-register formats per call (which is the non-trivial cost in JUCE).
juce::AudioPluginFormatManager& formatManager()
{
    static juce::AudioPluginFormatManager mgr;
    static bool initialised = false;
    if (! initialised)
    {
        mgr.addFormat (new juce::VST3PluginFormat());
      #if JUCE_PLUGINHOST_AU && JUCE_MAC
        mgr.addFormat (new juce::AudioUnitPluginFormat());
      #endif
        initialised = true;
    }
    return mgr;
}

juce::var makeError (const juce::String& message)
{
    juce::DynamicObject::Ptr obj (new juce::DynamicObject());
    obj->setProperty ("ok", false);
    obj->setProperty ("error", message);
    return juce::var (obj.get());
}

juce::var makeOk()
{
    juce::DynamicObject::Ptr obj (new juce::DynamicObject());
    obj->setProperty ("ok", true);
    return juce::var (obj.get());
}

void emit (const juce::var& reply)
{
    // One-line JSON terminated by '\n' so the Electron side can frame by
    // newline without buffering half-lines.
    auto serialized = juce::JSON::toString (reply, true /* allOnOneLine */);
    std::cout << serialized.toStdString() << '\n';
    std::cout.flush();
}

juce::StringArray defaultPluginSearchPaths (const juce::String& formatName)
{
    juce::StringArray paths;

  #if JUCE_MAC
    auto home = juce::File::getSpecialLocation (juce::File::userHomeDirectory);
    if (formatName.equalsIgnoreCase ("VST3"))
    {
        paths.add (home.getChildFile ("Library/Audio/Plug-Ins/VST3").getFullPathName());
        paths.add ("/Library/Audio/Plug-Ins/VST3");
    }
    else if (formatName.equalsIgnoreCase ("AudioUnit"))
    {
        paths.add (home.getChildFile ("Library/Audio/Plug-Ins/Components").getFullPathName());
        paths.add ("/Library/Audio/Plug-Ins/Components");
    }
  #else
    juce::ignoreUnused (formatName);
  #endif

    return paths;
}

juce::String formatToContractId (const juce::String& formatName)
{
    if (formatName.equalsIgnoreCase ("VST3"))      return "vst3";
    if (formatName.equalsIgnoreCase ("AudioUnit")) return "au";
    if (formatName.equalsIgnoreCase ("CLAP"))      return "clap";
    return formatName.toLowerCase();
}

juce::var describePlugin (const juce::PluginDescription& desc)
{
    juce::DynamicObject::Ptr obj (new juce::DynamicObject());
    auto formatId = formatToContractId (desc.pluginFormatName);
    juce::String idSuffix;
    if (desc.uniqueId != 0)
        idSuffix = juce::String::toHexString (desc.uniqueId);
    else if (desc.deprecatedUid != 0)
        idSuffix = juce::String::toHexString (desc.deprecatedUid);
    else
        idSuffix = juce::String (desc.fileOrIdentifier.hashCode64());

    obj->setProperty ("id", formatId + ":" + idSuffix);
    obj->setProperty ("name", desc.name);
    obj->setProperty ("vendor", desc.manufacturerName);
    obj->setProperty ("format", formatId);
    obj->setProperty ("version", desc.version);
    obj->setProperty ("path", desc.fileOrIdentifier);

    juce::Array<juce::var> cats;
    cats.add (juce::var (desc.category));
    obj->setProperty ("categories", cats);

    obj->setProperty ("isSupported", true);
    obj->setProperty ("failureReason", juce::var());
    return juce::var (obj.get());
}

juce::var makeScanFailure (const juce::String& formatId,
                           const juce::String& path,
                           const juce::String& reason)
{
    juce::DynamicObject::Ptr f (new juce::DynamicObject());
    f->setProperty ("format", formatId);
    f->setProperty ("path", path);
    f->setProperty ("failureReason", reason);
    return juce::var (f.get());
}

juce::String normaliseScanFormatId (const juce::String& raw)
{
    if (raw.equalsIgnoreCase ("all"))       return "all";
    if (raw.equalsIgnoreCase ("vst3"))      return "vst3";
    if (raw.equalsIgnoreCase ("VST3"))      return "vst3";
    if (raw.equalsIgnoreCase ("au"))        return "au";
    if (raw.equalsIgnoreCase ("AudioUnit")) return "au";
    return raw.toLowerCase();
}

juce::String bundleFormatForPath (const juce::File& file)
{
    auto ext = file.getFileExtension();
    if (ext.equalsIgnoreCase (".vst3"))      return "vst3";
    if (ext.equalsIgnoreCase (".component")) return "au";
    return {};
}

bool scanFormatMatches (const juce::String& requestedFormat,
                        const juce::String& candidateFormat)
{
    return requestedFormat == "all" || candidateFormat.equalsIgnoreCase (requestedFormat);
}

struct PluginScanCandidate
{
    juce::String formatId;
    juce::String path;
};

// ---------------------------------------------------------------------------
// v3.171 — per-plugin metadata cache.
//
// Goal: Ableton-style fast repeat scans. The expensive part of a scan is the
// `--scan-one` child per plugin (~700 ms of JUCE plugin format discovery
// each). On a typical mastering rig with 400-500 installed plugins almost
// none of them change between sessions, so re-running findAllTypesForFile on
// every bundle every time is pure waste. Once we have a successful metadata
// blob for a plugin at <path>, we keep it; only re-scan when the bundle's
// mtime/size signature changes (install, update, removal).
//
// Cache file: ~/Library/Caches/com.ethansk.producerplayer/plugin-scan-cache.json
//   {
//     "version": 1,
//     "entries": [
//       { "format": "vst3", "path": "...", "mtime": <ms>, "size": <bytes>,
//         "plugins": [<describePlugin objects>], "failed": [<entries>] }
//     ]
//   }
//
// Cache key: format + path. Validity check: stored mtime/size match the
// bundle directory's current mtime + Info.plist size. Mismatched / missing
// entries fall back to a fresh `--scan-one`. After every full scan we
// rewrite the cache to drop entries for plugins that no longer exist.
//
// Crash-safety: a hung/crashed --scan-one still records a "failed" entry
// (with the failure reason) which we cache. A future scan only retries that
// bundle if its mtime/size changed, so a chronically-crashing plugin no
// longer takes the parent down on every restart. To force a full re-probe
// the user can delete the cache file or hit the existing manual rescan.
// ---------------------------------------------------------------------------

struct PluginCacheKey
{
    juce::String formatId;
    juce::String path;
    bool operator== (const PluginCacheKey& other) const
    {
        return formatId == other.formatId && path == other.path;
    }
};

struct PluginCacheKeyHash
{
    std::size_t operator() (const PluginCacheKey& k) const noexcept
    {
        return std::hash<std::string> {} ((k.formatId + "\n" + k.path).toStdString());
    }
};

struct PluginCacheEntry
{
    juce::int64 mtimeMs = 0;
    juce::int64 size = 0;
    juce::Array<juce::var> plugins;
    juce::Array<juce::var> failed;
};

juce::File getPluginScanCacheFile()
{
    auto caches = juce::File::getSpecialLocation (juce::File::userHomeDirectory)
                      .getChildFile ("Library")
                      .getChildFile ("Caches")
                      .getChildFile ("com.ethansk.producerplayer");
    if (! caches.exists())
        caches.createDirectory();
    return caches.getChildFile ("plugin-scan-cache.json");
}

// Compute a (mtime,size) signature for a plugin bundle. We use the bundle
// directory's modification time plus the size of its Contents/Info.plist
// (both formats are .vst3 / .component directory bundles on macOS that ship
// an Info.plist). If Info.plist isn't readable we fall back to the bundle
// dir's own mtime + 0; that still catches re-installs since the dir mtime
// updates whenever a child file is replaced.
void computePluginSignature (const juce::String& path,
                             juce::int64& outMtimeMs,
                             juce::int64& outSize)
{
    juce::File bundle (path);
    outMtimeMs = bundle.getLastModificationTime().toMilliseconds();
    auto plist = bundle.getChildFile ("Contents/Info.plist");
    outSize = plist.existsAsFile() ? plist.getSize() : 0;
}

std::unordered_map<PluginCacheKey, PluginCacheEntry, PluginCacheKeyHash>
loadPluginScanCache()
{
    std::unordered_map<PluginCacheKey, PluginCacheEntry, PluginCacheKeyHash> out;
    auto cacheFile = getPluginScanCacheFile();
    if (! cacheFile.existsAsFile()) return out;

    auto text = cacheFile.loadFileAsString();
    if (text.isEmpty()) return out;

    auto parsed = juce::JSON::parse (text);
    if (! parsed.isObject()) return out;

    auto version = (int) parsed.getProperty ("version", 0);
    if (version != 1) return out; // schema bump → invalidate the cache

    auto entries = parsed.getProperty ("entries", juce::var());
    if (! entries.isArray()) return out;
    if (auto* arr = entries.getArray())
    {
        for (auto& entry : *arr)
        {
            if (! entry.isObject()) continue;
            PluginCacheKey key;
            key.formatId = entry.getProperty ("format", "").toString();
            key.path     = entry.getProperty ("path",   "").toString();
            if (key.formatId.isEmpty() || key.path.isEmpty()) continue;
            PluginCacheEntry value;
            value.mtimeMs = (juce::int64) entry.getProperty ("mtime", 0);
            value.size    = (juce::int64) entry.getProperty ("size",  0);
            auto plugins = entry.getProperty ("plugins", juce::var());
            if (plugins.isArray())
                if (auto* p = plugins.getArray())
                    for (auto& v : *p) value.plugins.add (v);
            auto failed = entry.getProperty ("failed", juce::var());
            if (failed.isArray())
                if (auto* f = failed.getArray())
                    for (auto& v : *f) value.failed.add (v);
            out.emplace (key, std::move (value));
        }
    }
    return out;
}

void writePluginScanCache (
    const std::unordered_map<PluginCacheKey, PluginCacheEntry, PluginCacheKeyHash>& cache)
{
    juce::Array<juce::var> entries;
    for (const auto& kv : cache)
    {
        juce::DynamicObject::Ptr e (new juce::DynamicObject());
        e->setProperty ("format", kv.first.formatId);
        e->setProperty ("path",   kv.first.path);
        e->setProperty ("mtime",  kv.second.mtimeMs);
        e->setProperty ("size",   kv.second.size);
        e->setProperty ("plugins", kv.second.plugins);
        e->setProperty ("failed",  kv.second.failed);
        entries.add (juce::var (e.get()));
    }

    juce::DynamicObject::Ptr root (new juce::DynamicObject());
    root->setProperty ("version", 1);
    root->setProperty ("entries", entries);

    auto serialized = juce::JSON::toString (juce::var (root.get()));
    auto cacheFile = getPluginScanCacheFile();
    auto temp = cacheFile.getParentDirectory()
                     .getChildFile (cacheFile.getFileName() + ".tmp");
    temp.replaceWithText (serialized);
    temp.moveFileTo (cacheFile);
}

void addPluginScanCandidate (std::vector<PluginScanCandidate>& out,
                             juce::StringArray& seen,
                             const juce::String& formatId,
                             const juce::String& path)
{
    auto key = (formatId + "\n" + path).toLowerCase();
    if (seen.contains (key)) return;
    seen.add (key);
    out.push_back ({ formatId, path });
}

void collectPluginScanCandidatesFromRoot (const juce::File& root,
                                          const juce::String& requestedFormat,
                                          std::vector<PluginScanCandidate>& out,
                                          juce::StringArray& seen,
                                          int depth = 0)
{
    // Mirrors the Electron-side discovery cap generously while preventing
    // accidental symlink/deep-tree walks from turning a user-specified scan
    // path into an unbounded traversal. Real VST3/AU installs are shallow.
    constexpr int maxDepth = 32;

    auto directFormat = bundleFormatForPath (root);
    if (directFormat.isNotEmpty())
    {
        if (root.exists() && scanFormatMatches (requestedFormat, directFormat))
            addPluginScanCandidate (out, seen, directFormat, root.getFullPathName());
        return;
    }

    if (depth > maxDepth || ! root.exists() || ! root.isDirectory())
        return;

    juce::Array<juce::File> children;
    root.findChildFiles (children, juce::File::findDirectories, false);
    for (auto& child : children)
        collectPluginScanCandidatesFromRoot (child, requestedFormat, out, seen, depth + 1);
}

juce::StringArray defaultPluginSearchPathsForRequest (const juce::String& requestedFormat)
{
    juce::StringArray paths;
    if (requestedFormat == "all" || requestedFormat == "vst3")
        paths.addArray (defaultPluginSearchPaths ("VST3"));
    if (requestedFormat == "all" || requestedFormat == "au")
        paths.addArray (defaultPluginSearchPaths ("AudioUnit"));
    paths.removeDuplicates (false);
    return paths;
}

std::unique_ptr<juce::AudioPluginFormat> createPluginFormatForScan (const juce::String& formatId)
{
    if (formatId.equalsIgnoreCase ("vst3")) return std::make_unique<juce::VST3PluginFormat>();
  #if JUCE_PLUGINHOST_AU && JUCE_MAC
    if (formatId.equalsIgnoreCase ("au")) return std::make_unique<juce::AudioUnitPluginFormat>();
  #else
    juce::ignoreUnused (formatId);
  #endif
    return nullptr;
}

juce::var scanOnePluginInProcess (const juce::String& formatIdRaw, const juce::String& path)
{
    auto formatId = normaliseScanFormatId (formatIdRaw);
    juce::Array<juce::var> plugins;
    juce::Array<juce::var> failed;

    auto format = createPluginFormatForScan (formatId);
    if (! format)
    {
        failed.add (makeScanFailure (formatId, path, "unsupported plugin format"));
    }
    else
    {
        try
        {
            juce::OwnedArray<juce::PluginDescription> descs;
            format->findAllTypesForFile (descs, path);
            for (auto* desc : descs)
                if (desc != nullptr)
                    plugins.add (describePlugin (*desc));

            if (descs.isEmpty())
                failed.add (makeScanFailure (formatId, path, "metadata scan returned no plugin descriptions"));
        }
        catch (const std::exception& e)
        {
            failed.add (makeScanFailure (formatId, path, juce::String ("metadata scan threw: ") + e.what()));
        }
        catch (...)
        {
            failed.add (makeScanFailure (formatId, path, "metadata scan threw an unknown exception"));
        }
    }

    juce::DynamicObject::Ptr result (new juce::DynamicObject());
    result->setProperty ("ok", true);
    result->setProperty ("plugins", plugins);
    result->setProperty ("failed", failed);
    result->setProperty ("scanVersion", 2);
    return juce::var (result.get());
}

juce::var parseLastJsonObjectLine (const juce::String& output)
{
    juce::StringArray lines;
    lines.addLines (output);
    for (int i = lines.size(); --i >= 0; )
    {
        auto line = lines[i].trim();
        if (! line.startsWithChar ('{')) continue;
        auto parsed = juce::JSON::parse (line);
        if (parsed.isObject()) return parsed;
    }
    return juce::var();
}

// Run one --scan-one child for `candidate`, blocking until it exits or
// `scanTimeoutMs` is reached. Result is appended to `plugins` / `failed`.
//
// Internally identical to the original sequential implementation; pulled out
// into a per-candidate function so handleScanPlugins can drive a fixed-size
// pool of these in parallel without changing the result shape.
void runScanOneChild (const PluginScanCandidate& candidate,
                      juce::Array<juce::var>& plugins,
                      juce::Array<juce::var>& failed)
{
    auto exe = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getFullPathName();
    juce::StringArray args;
    args.add (exe);
    args.add ("--scan-one");
    args.add (candidate.formatId);
    args.add (candidate.path);

    juce::ChildProcess child;
    if (! child.start (args, juce::ChildProcess::wantStdOut))
    {
        failed.add (makeScanFailure (candidate.formatId, candidate.path,
                                     "metadata scan child could not be launched"));
        return;
    }

    constexpr int scanTimeoutMs = 30000;
    if (! child.waitForProcessToFinish (scanTimeoutMs))
    {
        child.kill();
        child.waitForProcessToFinish (2000);
        failed.add (makeScanFailure (candidate.formatId, candidate.path,
                                     "metadata scan child timed out"));
        return;
    }

    auto output = child.readAllProcessOutput();
    auto parsed = parseLastJsonObjectLine (output);
    if (! parsed.isObject())
    {
        auto exitCode = (int) child.getExitCode();
        failed.add (makeScanFailure (candidate.formatId, candidate.path,
                                     "metadata scan child exited without a JSON result (exit code "
                                         + juce::String (exitCode) + ")"));
        return;
    }

    if (! (bool) parsed["ok"])
    {
        auto error = parsed["error"].toString();
        if (error.isEmpty()) error = "metadata scan child returned failure";
        failed.add (makeScanFailure (candidate.formatId, candidate.path, error));
        return;
    }

    if (parsed["plugins"].isArray())
        if (auto* arr = parsed["plugins"].getArray())
            for (auto& plugin : *arr)
                plugins.add (plugin);

    if (parsed["failed"].isArray())
        if (auto* arr = parsed["failed"].getArray())
            for (auto& failure : *arr)
                failed.add (failure);
}

void emitScanProgress (int done, int total, const juce::String& currentPath)
{
    juce::DynamicObject::Ptr ev (new juce::DynamicObject());
    ev->setProperty ("event", "scan_progress");
    ev->setProperty ("done", done);
    ev->setProperty ("total", total);
    ev->setProperty ("current", currentPath);
    emit (juce::var (ev.get()));
}

// Compute the scan worker pool size. Bounded by the candidate count and
// hardware concurrency; capped at 8 to stay polite on developer laptops and
// avoid bursts of plugin DLLs / AU components hammering CoreAudio at once.
int computeScanWorkerCount (int candidateCount)
{
    if (candidateCount <= 1) return 1;
    auto hw = (int) std::thread::hardware_concurrency();
    if (hw <= 0) hw = 4;
    int n = std::min (hw, 8);
    n = std::min (n, candidateCount);
    if (n < 1) n = 1;
    return n;
}

juce::var handleScanPlugins (const juce::var& params)
{
    juce::String requestedFormat = "all";
    if (auto* obj = params.getDynamicObject())
        if (obj->hasProperty ("format"))
            requestedFormat = normaliseScanFormatId (params["format"].toString());

    juce::Array<juce::var> plugins;
    juce::Array<juce::var> failed;

    juce::StringArray searchPaths;
    if (auto* obj = params.getDynamicObject())
    {
        if (obj->hasProperty ("paths") && params["paths"].isArray())
        {
            if (auto* arr = params["paths"].getArray())
                for (auto& p : *arr)
                    searchPaths.add (p.toString());
        }
    }
    if (searchPaths.isEmpty())
        searchPaths = defaultPluginSearchPathsForRequest (requestedFormat);

    std::vector<PluginScanCandidate> candidates;
    juce::StringArray seenCandidates;
    for (auto& path : searchPaths)
        collectPluginScanCandidatesFromRoot (juce::File (path), requestedFormat, candidates, seenCandidates);

    std::sort (candidates.begin(), candidates.end(), [] (const auto& a, const auto& b) {
        auto byFormat = a.formatId.compareIgnoreCase (b.formatId);
        if (byFormat != 0) return byFormat < 0;
        return a.path.compareIgnoreCase (b.path) < 0;
    });

    // Crash-hardening: each plugin's metadata probe happens in a fresh copy
    // of this sidecar (`--scan-one`). If a vendor plugin aborts or segfaults
    // inside JUCE's findAllTypesForFile path, only the child dies; this parent
    // sidecar/scan job records that bundle as failed and continues.
    //
    // v3.170 — parallel pool.
    // The previous serial `runScanOneChild` loop took ~700 ms per plugin; on
    // a typical mastering rig with ~430 installed VST3/AU bundles that's a
    // 5-minute wall-clock walk that exceeds the renderer's 120 s IPC timeout.
    // We run a small pool of `--scan-one` children in parallel for the cache
    // misses (`computeScanWorkerCount`). Each worker still gets its own
    // process / address space, so crashing plugins remain isolated from the
    // parent and from each other.
    //
    // v3.171 — per-plugin metadata cache.
    // Before launching workers we load
    // ~/Library/Caches/com.ethansk.producerplayer/plugin-scan-cache.json and,
    // for each candidate whose (mtime,size) signature matches the cached
    // entry, append the cached `plugins`/`failed` directly. Repeat scans on
    // an unchanged catalogue go from ~75-90 s to ~1-2 s (Ableton-style fast
    // re-scan). Only first-time / changed bundles still pay the JUCE
    // `findAllTypesForFile` cost. Cache misses still go through `--scan-one`
    // so vendor crashes stay sandboxed; the resulting plugins/failed are
    // written back to the cache so a future scan hits.
    //
    // Per-candidate progress events `{"event":"scan_progress","done":k,
    // "total":n,"current":path}` are emitted as we complete each candidate
    // (cached or fresh-scanned), giving the Electron side a keepalive signal
    // so the IPC timeout no longer fires mid-scan and the renderer can show
    // "Scanning plugins (k/n: name)…".
    const int total = (int) candidates.size();

    // Load the prior cache and partition candidates into hits / misses.
    auto cache = loadPluginScanCache();
    std::unordered_map<PluginCacheKey, PluginCacheEntry, PluginCacheKeyHash> nextCache;
    nextCache.reserve ((size_t) total);

    std::vector<int> missIndexes;
    missIndexes.reserve ((size_t) total);

    std::atomic<int> completed { 0 };
    std::mutex resultsMutex;
    std::mutex progressMutex;
    std::mutex cacheMutex;

    auto recordCandidateProgress = [&] (const juce::String& path) {
        int done = completed.fetch_add (1, std::memory_order_relaxed) + 1;
        std::lock_guard<std::mutex> lock (progressMutex);
        emitScanProgress (done, total, path);
    };

    for (int idx = 0; idx < total; ++idx)
    {
        const auto& candidate = candidates[(size_t) idx];
        juce::int64 mtime = 0, size = 0;
        computePluginSignature (candidate.path, mtime, size);

        PluginCacheKey key { candidate.formatId, candidate.path };
        auto it = cache.find (key);
        if (it != cache.end() && it->second.mtimeMs == mtime && it->second.size == size)
        {
            // Cache hit — replay the prior result.
            for (int i = 0; i < it->second.plugins.size(); ++i)
                plugins.add (it->second.plugins[i]);
            for (int i = 0; i < it->second.failed.size(); ++i)
                failed.add (it->second.failed[i]);
            nextCache.emplace (key, it->second);
            recordCandidateProgress (candidate.path);
        }
        else
        {
            missIndexes.push_back (idx);
        }
    }

    const int missTotal = (int) missIndexes.size();
    const int workerCount = computeScanWorkerCount (missTotal);

    std::atomic<int> nextMissIdx { 0 };

    auto workerBody = [&]() {
        for (;;)
        {
            int slot = nextMissIdx.fetch_add (1, std::memory_order_relaxed);
            if (slot >= missTotal) return;
            int idx = missIndexes[(size_t) slot];

            const auto& candidate = candidates[(size_t) idx];

            juce::Array<juce::var> localPlugins;
            juce::Array<juce::var> localFailed;
            runScanOneChild (candidate, localPlugins, localFailed);

            // Snapshot signature at the time we actually probed so a later
            // race (file replaced mid-scan) doesn't poison the cache with
            // stale-mtime + new-result.
            juce::int64 mtime = 0, size = 0;
            computePluginSignature (candidate.path, mtime, size);

            {
                std::lock_guard<std::mutex> lock (resultsMutex);
                for (int i = 0; i < localPlugins.size(); ++i) plugins.add (localPlugins[i]);
                for (int i = 0; i < localFailed.size(); ++i) failed.add (localFailed[i]);
            }

            {
                std::lock_guard<std::mutex> lock (cacheMutex);
                PluginCacheKey key { candidate.formatId, candidate.path };
                PluginCacheEntry entry;
                entry.mtimeMs = mtime;
                entry.size    = size;
                entry.plugins = localPlugins;
                entry.failed  = localFailed;
                nextCache.emplace (std::move (key), std::move (entry));
            }

            recordCandidateProgress (candidate.path);
        }
    };

    if (workerCount <= 1 || missTotal == 0)
    {
        workerBody();
    }
    else
    {
        std::vector<std::thread> workers;
        workers.reserve ((size_t) workerCount);
        for (int w = 0; w < workerCount; ++w)
            workers.emplace_back (workerBody);
        for (auto& t : workers)
            if (t.joinable()) t.join();
    }

    // Persist the refreshed cache. Entries for plugins that are no longer on
    // disk are dropped because we only re-add the candidates we just walked.
    try
    {
        writePluginScanCache (nextCache);
    }
    catch (...)
    {
        // Cache I/O is best-effort; a failure here just means the next scan
        // re-probes everything. Don't let it break the live scan response.
    }

    juce::DynamicObject::Ptr result (new juce::DynamicObject());
    result->setProperty ("ok", true);
    result->setProperty ("plugins", plugins);
    result->setProperty ("failed", failed);
    result->setProperty ("scanVersion", 2);
    return juce::var (result.get());
}

// ---------------------------------------------------------------------------
// Phase 2: load / unload / process_block helpers
// ---------------------------------------------------------------------------

juce::AudioPluginFormat* pickFormatFor (const juce::String& formatHint,
                                        const juce::File& pluginFile)
{
    auto& mgr = formatManager();
    for (int i = 0; i < mgr.getNumFormats(); ++i)
    {
        auto* fmt = mgr.getFormat (i);
        if (! fmt) continue;
        if (formatHint.isNotEmpty())
        {
            if (formatToContractId (fmt->getName()).equalsIgnoreCase (formatHint))
                return fmt;
        }
        else if (fmt->fileMightContainThisPluginType (pluginFile.getFullPathName()))
        {
            return fmt;
        }
    }
    return nullptr;
}

juce::PluginDescription* findDescription (juce::KnownPluginList& list,
                                          juce::AudioPluginFormat& fmt,
                                          const juce::String& path)
{
    juce::OwnedArray<juce::PluginDescription> descs;
    fmt.findAllTypesForFile (descs, path);
    if (descs.isEmpty()) return nullptr;
    auto* chosen = descs[0];
    list.addType (*chosen);
    // The returned ptr is owned by `descs` which is about to go out of scope,
    // so we can't return it directly. Clone into KnownPluginList and look up.
    for (auto& d : list.getTypes())
        if (d.fileOrIdentifier == chosen->fileOrIdentifier)
            return new juce::PluginDescription (d);
    return nullptr;
}

juce::var handleLoadPlugin (const juce::var& params)
{
    auto* obj = params.getDynamicObject();
    if (! obj) return makeError ("load_plugin: params must be object");

    auto instanceId = obj->getProperty ("instanceId").toString();
    auto pluginPath = obj->getProperty ("pluginPath").toString();
    auto formatHint = obj->getProperty ("format").toString();
    double sampleRate = (double) obj->getProperty ("sampleRate");
    if (sampleRate <= 0.0) sampleRate = 48000.0;
    int blockSize = (int) obj->getProperty ("blockSize");
    if (blockSize <= 0) blockSize = 512;

    if (instanceId.isEmpty())
        return makeError ("load_plugin: instanceId is required");
    if (pluginPath.isEmpty())
        return makeError ("load_plugin: pluginPath is required");

    // Idempotent: if the instanceId already resolves to a loaded plugin,
    // return success. Saves a load/unload dance on reconnect/replay.
    auto stdId = instanceId.toStdString();
    if (g_instances.count (stdId) > 0)
    {
        auto& existing = g_instances.at (stdId);
        juce::DynamicObject::Ptr reply (new juce::DynamicObject());
        reply->setProperty ("ok", true);
        reply->setProperty ("instanceId", instanceId);
        reply->setProperty ("reportedLatencySamples",
                            existing.plugin ? existing.plugin->getLatencySamples() : 0);
        reply->setProperty ("numInputs",
                            existing.plugin ? existing.plugin->getTotalNumInputChannels() : 2);
        reply->setProperty ("numOutputs",
                            existing.plugin ? existing.plugin->getTotalNumOutputChannels() : 2);
        reply->setProperty ("alreadyLoaded", true);
        return juce::var (reply.get());
    }

    juce::File pluginFile (pluginPath);
    auto* fmt = pickFormatFor (formatHint, pluginFile);
    if (! fmt) return makeError ("load_plugin: no matching plugin format for " + pluginPath);

    juce::KnownPluginList list;
    std::unique_ptr<juce::PluginDescription> desc (findDescription (list, *fmt, pluginPath));
    if (! desc) return makeError ("load_plugin: plugin description not found at " + pluginPath);

    juce::String errorMessage;
    auto plugin = formatManager().createPluginInstance (*desc, sampleRate, blockSize, errorMessage);
    if (! plugin)
        return makeError (errorMessage.isEmpty() ? juce::String ("load_plugin: createPluginInstance failed")
                                                 : juce::String ("load_plugin: ") + errorMessage);

    // Nectar 4's AU asks for four inputs. Disabling its auxiliary bus also
    // crashes the AU. Keep the buses enabled and supply silence to unconnected
    // inputs below. Found and fixed by GPT-6.3 Astra.
    plugin->enableAllBuses();
    plugin->prepareToPlay (sampleRate, blockSize);

    LoadedInstance li;
    li.preparedSampleRate = sampleRate;
    li.preparedBlockSize = blockSize;
    int latency = plugin->getLatencySamples();
    int numIn = plugin->getTotalNumInputChannels();
    int numOut = plugin->getTotalNumOutputChannels();
    li.plugin = std::move (plugin);
    g_instances[stdId] = std::move (li);

    juce::DynamicObject::Ptr reply (new juce::DynamicObject());
    reply->setProperty ("ok", true);
    reply->setProperty ("instanceId", instanceId);
    reply->setProperty ("reportedLatencySamples", latency);
    reply->setProperty ("numInputs", numIn);
    reply->setProperty ("numOutputs", numOut);
    return juce::var (reply.get());
}

juce::var handleUnloadPlugin (const juce::var& params)
{
    auto* obj = params.getDynamicObject();
    if (! obj) return makeError ("unload_plugin: params must be object");
    auto instanceId = obj->getProperty ("instanceId").toString();
    auto stdId = instanceId.toStdString();
    auto it = g_instances.find (stdId);
    if (it == g_instances.end())
    {
        // Idempotent: unloading an unknown instance is a no-op success. Keeps
        // the reconciliation diff logic (Electron side) simple — it can just
        // fire unload for every removed slot without worrying about races.
        juce::DynamicObject::Ptr reply (new juce::DynamicObject());
        reply->setProperty ("ok", true);
        reply->setProperty ("instanceId", instanceId);
        reply->setProperty ("wasLoaded", false);
        return juce::var (reply.get());
    }
    // Close any open editor first so the window isn't left pointing at
    // a plugin we're about to destroy. This also emits editor_closed so
    // the renderer can clear its "open" state without a race.
    closeEditorForInstanceIfOpen (stdId);

    if (it->second.plugin)
        it->second.plugin->releaseResources();
    g_instances.erase (it);
    juce::DynamicObject::Ptr reply (new juce::DynamicObject());
    reply->setProperty ("ok", true);
    reply->setProperty ("instanceId", instanceId);
    reply->setProperty ("wasLoaded", true);
    return juce::var (reply.get());
}

static bool decodeBufferFromBase64 (const juce::String& b64,
                                    int channels,
                                    int frames,
                                    juce::AudioBuffer<float>& outBuf)
{
    juce::MemoryOutputStream raw;
    if (! juce::Base64::convertFromBase64 (raw, b64))
        return false;
    const auto* data = static_cast<const float*> (raw.getData());
    auto byteSize = raw.getDataSize();
    auto expectedBytes = (size_t) channels * (size_t) frames * sizeof (float);
    outBuf.setSize (channels, frames, /*keepContent*/ false, /*clearExtra*/ true, /*avoidRealloc*/ false);
    if (byteSize != expectedBytes)
        return false;
    // Deinterleave.
    for (int frame = 0; frame < frames; ++frame)
        for (int ch = 0; ch < channels; ++ch)
            outBuf.setSample (ch, frame, data[frame * channels + ch]);
    return true;
}

static juce::String encodeBufferToBase64 (const juce::AudioBuffer<float>& buf)
{
    const int channels = buf.getNumChannels();
    const int frames = buf.getNumSamples();
    std::vector<float> interleaved ((size_t) channels * (size_t) frames);
    for (int frame = 0; frame < frames; ++frame)
        for (int ch = 0; ch < channels; ++ch)
            interleaved[(size_t) (frame * channels + ch)] = buf.getSample (ch, frame);
    return juce::Base64::toBase64 (interleaved.data(),
                                   interleaved.size() * sizeof (float));
}

juce::var handleProcessBlock (const juce::var& params)
{
    auto* obj = params.getDynamicObject();
    if (! obj) return makeError ("process_block: params must be object");

    int channels = (int) obj->getProperty ("channels");
    if (channels <= 0) channels = 2;
    int frames = (int) obj->getProperty ("frames");
    auto bufferBase64 = obj->getProperty ("bufferBase64").toString();

    if (frames <= 0 || bufferBase64.isEmpty())
        return makeError ("process_block: frames and bufferBase64 required");
    if (channels > 8 || frames > 262144)
        return makeError ("process_block: buffer dimensions too large");

    double sampleRate = (double) obj->getProperty ("sampleRate");
    int blockSize = (int) obj->getProperty ("blockSize");
    if (sampleRate <= 0.0) sampleRate = 48000.0;
    blockSize = juce::jmax (frames, blockSize);

    // Collect enabled instances, in declared order, along with per-slot
    // Ableton-style I/O gains. Unknown/disabled slots are skipped silently
    // (the Electron side is the source of truth for chain membership; if a
    // load_plugin race hasn't finished we'd rather pass audio through than
    // drop it). Per-slot gains default to 1.0 (unity) when missing.
    struct ChainEntry
    {
        LoadedInstance* instance;
        float inputGain;
        float outputGain;
    };
    auto clampSlotGain = [] (const juce::var& raw) -> float
    {
        if (! raw.isDouble() && ! raw.isInt() && ! raw.isInt64()) return 1.0f;
        double v = (double) raw;
        if (! std::isfinite (v)) return 1.0f;
        if (v < 0.0) v = 0.0;
        if (v > 2.0) v = 2.0;
        return (float) v;
    };
    juce::Array<ChainEntry> enabledChain;
    if (auto chainVar = obj->getProperty ("chain"); chainVar.isArray())
    {
        if (auto* arr = chainVar.getArray())
        {
            for (auto& entry : *arr)
            {
                if (! entry.isObject()) continue;
                auto enabled = (bool) entry["enabled"];
                if (! enabled) continue;
                auto slotId = entry["instanceId"].toString().toStdString();
                auto it = g_instances.find (slotId);
                if (it == g_instances.end() || ! it->second.plugin) continue;
                ChainEntry ce;
                ce.instance = &it->second;
                ce.inputGain = clampSlotGain (entry["inputGainLinear"]);
                ce.outputGain = clampSlotGain (entry["outputGainLinear"]);
                enabledChain.add (ce);
            }
        }
    }

    // Ethan's invariant — empty/all-disabled chain == identity passthrough.
    // Return the exact payload we received; do not decode/re-encode or risk
    // converting malformed input into silence when no DSP will run.
    if (enabledChain.isEmpty())
    {
        juce::DynamicObject::Ptr reply (new juce::DynamicObject());
        reply->setProperty ("ok", true);
        reply->setProperty ("channels", channels);
        reply->setProperty ("frames", frames);
        reply->setProperty ("bufferBase64", bufferBase64);
        reply->setProperty ("processedSlots", 0);
        return juce::var (reply.get());
    }

    juce::AudioBuffer<float> buffer (channels, frames);
    if (! decodeBufferFromBase64 (bufferBase64, channels, frames, buffer))
        return makeError ("process_block: bufferBase64 size does not match frames/channels");

    juce::MidiBuffer emptyMidi;
    for (auto& slot : enabledChain)
    {
        auto* loaded = slot.instance;
        if (! loaded || ! loaded->plugin) continue;
        if (std::abs (loaded->preparedSampleRate - sampleRate) > 0.01
            || loaded->preparedBlockSize != blockSize)
        {
            loaded->plugin->releaseResources();
            loaded->plugin->prepareToPlay (sampleRate, blockSize);
            loaded->preparedSampleRate = sampleRate;
            loaded->preparedBlockSize = blockSize;
        }
        // v3.186 — per-plugin Ableton-style I/O gains: input gain pre-DSP,
        // output gain post-DSP. Identity (1.0) is a no-op fast-path in
        // JUCE's applyGain implementation.
        if (slot.inputGain != 1.0f) buffer.applyGain (slot.inputGain);
        // Some plugins keep auxiliary buses enabled or change layout during
        // state restore. Supply all channels JUCE can address, clear unconnected
        // inputs every block, and return only the main output. — GPT-6.3 Astra
        auto& plugin = *loaded->plugin;
        const int inputs = plugin.getMainBusNumInputChannels();
        const int outputs = plugin.getMainBusNumOutputChannels();
        const int width = juce::jmax (plugin.getTotalNumInputChannels(),
                                       plugin.getTotalNumOutputChannels());
        if (inputs <= 0 || outputs <= 0)
            return makeError ("process_block: no main audio input or output");
        if (inputs == channels && outputs == channels && width == channels)
        {
            plugin.processBlock (buffer, emptyMidi);
        }
        else
        {
            juce::AudioBuffer<float> routed (width, frames);
            routed.clear();
            if (inputs == 1 && channels == 2)
            {
                routed.addFrom (0, 0, buffer, 0, 0, frames, 0.5f);
                routed.addFrom (0, 0, buffer, 1, 0, frames, 0.5f);
            }
            else
            {
                for (int ch = 0; ch < juce::jmin (inputs, channels); ++ch)
                    routed.copyFrom (ch, 0, buffer, ch, 0, frames);
            }
            plugin.processBlock (routed, emptyMidi);
            for (int ch = 0; ch < channels; ++ch)
            {
                if (ch < outputs || outputs == 1)
                    buffer.copyFrom (ch, 0, routed, outputs == 1 ? 0 : ch, 0, frames);
                else
                    buffer.clear (ch, 0, frames);
            }
        }
        if (slot.outputGain != 1.0f) buffer.applyGain (slot.outputGain);
    }

    juce::DynamicObject::Ptr reply (new juce::DynamicObject());
    reply->setProperty ("ok", true);
    reply->setProperty ("channels", channels);
    reply->setProperty ("frames", frames);
    reply->setProperty ("bufferBase64", encodeBufferToBase64 (buffer));
    reply->setProperty ("processedSlots", enabledChain.size());
    return juce::var (reply.get());
}

juce::var handleSetParameter (const juce::var& params)
{
    auto* obj = params.getDynamicObject();
    if (! obj) return makeError ("set_parameter: params must be object");
    auto instanceId = obj->getProperty ("instanceId").toString().toStdString();
    int paramIndex = (int) obj->getProperty ("paramIndex");
    float value = (float) (double) obj->getProperty ("value");
    auto it = g_instances.find (instanceId);
    if (it == g_instances.end() || ! it->second.plugin)
        return makeError ("set_parameter: unknown instanceId");
    auto& params2 = it->second.plugin->getParameters();
    if (paramIndex < 0 || paramIndex >= params2.size())
        return makeError ("set_parameter: paramIndex out of range");
    params2[paramIndex]->setValueNotifyingHost (juce::jlimit (0.0f, 1.0f, value));
    return makeOk();
}

juce::var handleGetParameter (const juce::var& params)
{
    auto* obj = params.getDynamicObject();
    if (! obj) return makeError ("get_parameter: params must be object");
    auto instanceId = obj->getProperty ("instanceId").toString().toStdString();
    int paramIndex = (int) obj->getProperty ("paramIndex");
    auto it = g_instances.find (instanceId);
    if (it == g_instances.end() || ! it->second.plugin)
        return makeError ("get_parameter: unknown instanceId");
    auto& params2 = it->second.plugin->getParameters();
    if (paramIndex < 0 || paramIndex >= params2.size())
        return makeError ("get_parameter: paramIndex out of range");
    juce::DynamicObject::Ptr reply (new juce::DynamicObject());
    reply->setProperty ("ok", true);
    reply->setProperty ("value", (double) params2[paramIndex]->getValue());
    return juce::var (reply.get());
}

juce::var handleGetPluginState (const juce::var& params)
{
    auto* obj = params.getDynamicObject();
    if (! obj) return makeError ("get_plugin_state: params must be object");
    auto instanceId = obj->getProperty ("instanceId").toString().toStdString();
    auto it = g_instances.find (instanceId);
    if (it == g_instances.end() || ! it->second.plugin)
        return makeError ("get_plugin_state: unknown instanceId");
    juce::MemoryBlock mb;
    it->second.plugin->getStateInformation (mb);
    auto b64 = juce::Base64::toBase64 (mb.getData(), mb.getSize());
    juce::DynamicObject::Ptr reply (new juce::DynamicObject());
    reply->setProperty ("ok", true);
    reply->setProperty ("stateBase64", b64);
    return juce::var (reply.get());
}

juce::var handleSetPluginState (const juce::var& params)
{
    auto* obj = params.getDynamicObject();
    if (! obj) return makeError ("set_plugin_state: params must be object");
    auto instanceId = obj->getProperty ("instanceId").toString().toStdString();
    auto it = g_instances.find (instanceId);
    if (it == g_instances.end() || ! it->second.plugin)
        return makeError ("set_plugin_state: unknown instanceId");
    auto stateBase64 = obj->getProperty ("stateBase64").toString();
    juce::MemoryOutputStream raw;
    juce::Base64::convertFromBase64 (raw, stateBase64);
    it->second.plugin->setStateInformation (raw.getData(), (int) raw.getDataSize());
    return makeOk();
}

// ---------------------------------------------------------------------------
// Phase 3: we need a real JUCE message loop running on the main thread so
// plugin editor windows can receive Cocoa events. The previous design
// blocked the main thread in std::getline, which was fine while the sidecar
// had no GUI surface but would freeze any native editor we opened.
//
// Strategy:
//   - main thread     → MessageManager::runDispatchLoopUntil(20ms) slices
//   - stdin thread    → reads newline-delimited JSON from std::cin and
//                        bounces each command to the message thread via
//                        MessageManager::callAsync. Heavy work (plugin
//                        instantiation, editor creation) happens on the
//                        message thread.
//   - `shutdown`      → drains message-thread state, then flips g_shouldExit
//                        so main() can unwind cleanly.
//
// All touches of g_instances and g_openEditors happen on the message
// thread, so we don't need a mutex.
// ---------------------------------------------------------------------------

juce::var dispatchMethodOnMessageThread (const juce::String& method, const juce::var& params)
{
    jassert (std::this_thread::get_id() == g_messageThreadId);

    if (method == "scan_plugins")      return handleScanPlugins (params);
    if (method == "load_plugin")       return handleLoadPlugin (params);
    if (method == "unload_plugin")     return handleUnloadPlugin (params);
    if (method == "process_block")     return handleProcessBlock (params);
    if (method == "set_parameter")     return handleSetParameter (params);
    if (method == "get_parameter")     return handleGetParameter (params);
    if (method == "get_plugin_state")  return handleGetPluginState (params);
    if (method == "set_plugin_state")  return handleSetPluginState (params);
    if (method == "open_editor")       return handleOpenEditor (params);
    if (method == "close_editor")      return handleCloseEditor (params);

    return makeError ("unknown method: " + method);
}

void processCommandOnMessageThread (const juce::String& method,
                                    const juce::var& params,
                                    juce::var id,
                                    bool isShutdown)
{
    if (isShutdown)
    {
        closeAllEditorsAndReleasePlugins();

        auto ack = makeOk();
        if (auto* ackObj = ack.getDynamicObject())
            if (! id.isVoid())
                ackObj->setProperty ("id", id);
        emit (ack);

        // Outer loop owns exit — see g_shouldExit in runRepl().
        return;
    }

    auto result = dispatchMethodOnMessageThread (method, params);
    if (auto* obj = result.getDynamicObject())
        if (! id.isVoid())
            obj->setProperty ("id", id);
    emit (result);
}

// Global flag the stdin thread flips when the REPL should exit. We don't
// use MessageManager::stopDispatchLoop here because on a console app
// (no JUCEApplication) stopping the Cocoa runloop from inside a callAsync
// has caused crashes in testing (observed: SIGSEGV during NSApp teardown).
// Instead we own the outer loop and pump JUCE events in small slices.
std::atomic<bool> g_shouldExit { false };

void runRepl()
{
    juce::ScopedJuceInitialiser_GUI juceInit;
    g_messageThreadId = std::this_thread::get_id();

    juce::DynamicObject::Ptr hello (new juce::DynamicObject());
    hello->setProperty ("event", "ready");
    hello->setProperty ("version", "0.3.0");
    emit (juce::var (hello.get()));

    // stdin reader — runs on a background thread so the main thread stays
    // free to pump the message loop. Every parsed line is bounced back to
    // the message thread via callAsync (so plugin state, editor windows,
    // etc. are all touched from the same thread).
    std::thread stdinThread ([]() {
        std::string line;
        line.reserve (1 << 16);
        while (std::getline (std::cin, line))
        {
            if (g_shouldExit) break;
            if (line.empty()) continue;

            juce::String lineCopy (line);
            juce::MessageManager::callAsync ([lineCopy]() {
                auto parsed = juce::JSON::parse (lineCopy);
                if (! parsed.isObject())
                {
                    emit (makeError ("command must be a JSON object"));
                    return;
                }
                auto method = parsed["method"].toString();
                auto id = parsed["id"];
                auto params = parsed["params"];
                const bool isShutdown = (method == "shutdown");
                processCommandOnMessageThread (method, params, id, isShutdown);
                if (isShutdown) g_shouldExit = true;
            });
        }
        // If stdin closes while commands are queued, enqueue exit behind
        // those commands so piped requests still run before teardown.
        juce::MessageManager::callAsync ([]() { g_shouldExit = true; });
    });

    // Pump the JUCE message loop in small slices so Cocoa events (plugin
    // editor input, redraws) get serviced AND we can observe
    // g_shouldExit between slices. This avoids the stopDispatchLoop
    // crash path we saw when trying to tear down from inside callAsync.
    auto* mm = juce::MessageManager::getInstance();
    while (! g_shouldExit)
    {
        mm->runDispatchLoopUntil (20 /* ms */);
    }

    // Explicit EOF can set g_shouldExit without a shutdown command. Clean up
    // while ScopedJuceInitialiser_GUI is still alive, otherwise global plugin
    // destructors can run after JUCE/Cocoa teardown.
    closeAllEditorsAndReleasePlugins();

    // Detach — std::cin.read blocks and there's no portable way to
    // interrupt it. Process exit will reclaim the thread.
    stdinThread.detach();
}
} // namespace

int main (int argc, char** argv)
{
    if (argc > 1 && juce::String (argv[1]) == "--scan-one")
    {
        juce::ScopedJuceInitialiser_GUI juceInit;
        if (argc < 4)
        {
            emit (makeError ("--scan-one requires <format> <path>"));
            return 2;
        }

        emit (scanOnePluginInProcess (juce::String (argv[2]), juce::String (argv[3])));
        return 0;
    }

    if (argc > 1 && juce::String (argv[1]) == "--scan")
    {
        juce::ScopedJuceInitialiser_GUI juceInit;
        juce::DynamicObject::Ptr params (new juce::DynamicObject());
        emit (handleScanPlugins (juce::var (params.get())));
        return 0;
    }

    runRepl();
    return 0;
}
