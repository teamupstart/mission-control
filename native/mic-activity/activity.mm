#include <CoreAudio/CoreAudio.h>
#include <node_api.h>
#include <libproc.h>
#include <unistd.h>
#include <algorithm>
#include <string>
#include <vector>

static napi_value failure(napi_env env, OSStatus status) {
  auto message = "CoreAudio input query failed (" + std::to_string(status) + ").";
  napi_throw_error(env, nullptr, message.c_str());
  return nullptr;
}

// The most apps a transition names, and the longest name kept. Names are bundle identifiers
// or process names, never window titles or audio.
static const size_t kMaxApps = 8;
static const size_t kMaxName = 100;

static std::string appName(AudioObjectID object, pid_t pid) API_AVAILABLE(macos(14.2)) {
  AudioObjectPropertyAddress property = {kAudioProcessPropertyBundleID,
    kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
  CFStringRef bundle = nullptr;
  UInt32 size = sizeof(bundle);
  std::string name;
  if (AudioObjectGetPropertyData(object, &property, 0, nullptr, &size, &bundle) == noErr && bundle) {
    char buffer[kMaxName * 4 + 1];
    if (CFStringGetCString(bundle, buffer, sizeof(buffer), kCFStringEncodingUTF8)) name = buffer;
    CFRelease(bundle);
  }
  if (name.empty()) {
    char buffer[kMaxName * 4 + 1];
    if (proc_name(pid, buffer, sizeof(buffer)) > 0) name = buffer;
  }
  // Both lookups failed: no name, never a stand-in. The caller leaves the process out of the list, so an
  // unresolved holder shows as unresolved and cannot replace the last holder that was identified.
  if (name.size() > kMaxName) name.resize(kMaxName);
  return name;
}

// One pass over the audio processes. `busy` is whether any process other than the shell and the
// listener has input running; `apps` (when given) names up to kMaxApps of them.
static OSStatus scan(int32_t listener, bool *busy, std::vector<std::string> *apps) API_AVAILABLE(macos(14.2)) {
  AudioObjectPropertyAddress property = {kAudioHardwarePropertyProcessObjectList,
    kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
  UInt32 bytes = 0;
  OSStatus status = AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &property, 0, nullptr, &bytes);
  if (status) return status;
  std::vector<AudioObjectID> objects(bytes / sizeof(AudioObjectID));
  if (bytes) status = AudioObjectGetPropertyData(kAudioObjectSystemObject, &property, 0, nullptr, &bytes, objects.data());
  if (status) return status;
  *busy = false;
  for (size_t i = 0; i < bytes / sizeof(AudioObjectID); ++i) {
    pid_t pid;
    UInt32 size = sizeof(pid);
    property.mSelector = kAudioProcessPropertyPID;
    status = AudioObjectGetPropertyData(objects[i], &property, 0, nullptr, &size, &pid);
    if (status == kAudioHardwareBadObjectError) continue;
    if (status) return status;
    if (pid == getpid() || pid == listener) continue;
    UInt32 input;
    size = sizeof(input);
    property.mSelector = kAudioProcessPropertyIsRunningInput;
    status = AudioObjectGetPropertyData(objects[i], &property, 0, nullptr, &size, &input);
    if (status == kAudioHardwareBadObjectError) continue;
    if (status) return status;
    // Every process is still queried, so a later failing query fails the scan exactly as before.
    if (input == 0) continue;
    *busy = true;
    if (apps) {
      std::string name = appName(objects[i], pid);
      // Distinct names: two processes of one app share an identifier and are one holder, so a second one
      // neither repeats the name nor uses up one of the slots that another app could take.
      if (!name.empty() && std::find(apps->begin(), apps->end(), name) == apps->end()) apps->push_back(name);
    }
  }
  // The cap is applied to the sorted names, not to the order CoreAudio lists the processes in, so the same
  // holders always give the same eight and a changed enumeration order is no change in who holds the microphone.
  if (apps) {
    std::sort(apps->begin(), apps->end());
    if (apps->size() > kMaxApps) apps->resize(kMaxApps);
  }
  return noErr;
}

static int32_t listenerArgument(napi_env env, napi_callback_info info) {
  napi_value arg;
  size_t argc = 1;
  int32_t listener = -1;
  napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr);
  if (argc) napi_get_value_int32(env, arg, &listener);
  return listener;
}

static napi_value running(napi_env env, napi_callback_info info) {
  if (@available(macOS 14.2, *)) {
    bool busy = false;
    OSStatus status = scan(listenerArgument(env, info), &busy, nullptr);
    if (status) return failure(env, status);
    napi_value result;
    napi_get_boolean(env, busy, &result);
    return result;
  }
  napi_throw_error(env, nullptr, "Call detection requires macOS 14.2 or later.");
  return nullptr;
}

// One scan, both answers: whether another app has input running and which apps. Taking them together
// keeps the names tied to the reading that said a call was on, and a failing query fails the whole scan
// exactly as `running` does.
static napi_value sample(napi_env env, napi_callback_info info) {
  if (@available(macOS 14.2, *)) {
    bool busy = false;
    std::vector<std::string> apps;
    OSStatus status = scan(listenerArgument(env, info), &busy, &apps);
    if (status) return failure(env, status);
    napi_value result, running, holders;
    napi_create_object(env, &result);
    napi_get_boolean(env, busy, &running);
    napi_set_named_property(env, result, "running", running);
    napi_create_array_with_length(env, apps.size(), &holders);
    for (size_t i = 0; i < apps.size(); ++i) {
      napi_value name;
      napi_create_string_utf8(env, apps[i].c_str(), NAPI_AUTO_LENGTH, &name);
      napi_set_element(env, holders, (uint32_t)i, name);
    }
    napi_set_named_property(env, result, "holders", holders);
    return result;
  }
  napi_throw_error(env, nullptr, "Call detection requires macOS 14.2 or later.");
  return nullptr;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor props[] = {
    {"running", nullptr, running, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"sample", nullptr, sample, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, 2, props);
  return exports;
}
