// Linked into the private test build of the addon in place of the two HAL reads.
#include <CoreAudio/CoreAudio.h>
#include <cstdlib>
#include <cstring>
#include <unistd.h>

namespace {
constexpr AudioObjectID shell = 10, listener = 11, changing = 12, other = 13;
constexpr AudioObjectID processes[] = {shell, listener, changing, other};

bool scenario(const char* name) {
  const char* selected = std::getenv("MC_TEST_MIC_ACTIVITY");
  return selected && std::strcmp(selected, name) == 0;
}

// "crowd": the shell, the listener and nine other apps all running input, listed in the order the test picks
// (MC_TEST_MIC_REVERSE flips it), to show the cap does not depend on the order CoreAudio lists them in.
constexpr AudioObjectID crowdFirst = 20, crowdMax = 9;
AudioObjectID crowdSize() {
  const char* chosen = std::getenv("MC_TEST_MIC_CROWD");
  const int size = chosen ? std::atoi(chosen) : static_cast<int>(crowdMax);
  return size < 1 ? 1 : size > static_cast<int>(crowdMax) ? crowdMax : static_cast<AudioObjectID>(size);
}
UInt32 listBytes() { return scenario("crowd") ? (2 + crowdSize()) * sizeof(AudioObjectID) : sizeof(processes); }
void fillList(void* output) {
  if (!scenario("crowd")) { std::memcpy(output, processes, sizeof(processes)); return; }
  AudioObjectID* out = static_cast<AudioObjectID*>(output);
  out[0] = shell;
  out[1] = listener;
  for (AudioObjectID i = 0; i < crowdSize(); ++i) {
    out[2 + i] = crowdFirst + (std::getenv("MC_TEST_MIC_REVERSE") ? crowdSize() - 1 - i : i);
  }
}
bool crowded(AudioObjectID object) { return scenario("crowd") && object >= crowdFirst; }

bool processList(AudioObjectID object, const AudioObjectPropertyAddress* address) {
  return object == kAudioObjectSystemObject && address->mSelector == kAudioHardwarePropertyProcessObjectList;
}
}

OSStatus AudioObjectGetPropertyDataSize(AudioObjectID object, const AudioObjectPropertyAddress* address,
                                        UInt32, const void*, UInt32* bytes) {
  if (!processList(object, address)) return kAudioHardwareUnknownPropertyError;
  if (scenario("list-size-error")) return kAudioHardwareBadObjectError;
  *bytes = listBytes();
  return noErr;
}

OSStatus AudioObjectGetPropertyData(AudioObjectID object, const AudioObjectPropertyAddress* address,
                                    UInt32, const void*, UInt32* bytes, void* output) {
  if (processList(object, address)) {
    if (scenario("list-read-error")) return kAudioHardwareBadObjectError;
    if (*bytes < listBytes()) return kAudioHardwareBadPropertySizeError;
    fillList(output);
    *bytes = listBytes();
    return noErr;
  }
  if (address->mSelector == kAudioProcessPropertyBundleID) {
    if (*bytes != sizeof(CFStringRef)) return kAudioHardwareBadPropertySizeError;
    if (object == other && (scenario("bundle-error") || scenario("unresolved"))) return kAudioHardwareIllegalOperationError;
    // "duplicate": a second process of the same app, running input too.
    if (crowded(object)) {
      static const char* const names[] = {"crowd.a", "crowd.b", "crowd.c", "crowd.d", "crowd.e", "crowd.f", "crowd.g", "crowd.h", "crowd.i"};
      *static_cast<CFStringRef*>(output) = CFStringCreateWithCString(nullptr, names[object - crowdFirst], kCFStringEncodingUTF8);
      return noErr;
    }
    *static_cast<CFStringRef*>(output) = object == other || (object == changing && scenario("duplicate")) ? CFSTR("test.other.app") : CFSTR("test.own.app");
    return noErr;
  }
  if (*bytes != sizeof(UInt32)) return kAudioHardwareBadPropertySizeError;
  if (address->mSelector == kAudioProcessPropertyPID) {
    if (object == changing && scenario("vanished-pid")) return kAudioHardwareBadObjectError;
    if (object == changing && scenario("pid-error")) return kAudioHardwareIllegalOperationError;
    // "unresolved": no bundle name and a process no one can look up, so neither name lookup can succeed.
    // "bundle-error" with MC_TEST_MIC_OTHER_PID: the holder is that real process, so the process-name fallback
    // has a name to find: the one the test gave the process it started.
    const char* named = std::getenv("MC_TEST_MIC_OTHER_PID");
    if (object == other && scenario("bundle-error") && named) { *static_cast<pid_t*>(output) = std::atoi(named); return noErr; }
    *static_cast<pid_t*>(output) = object == shell ? getpid() : object == other && scenario("unresolved") ? 2147483000 : getpid() + object;
    return noErr;
  }
  if (address->mSelector == kAudioProcessPropertyIsRunningInput) {
    if (object == changing && scenario("vanished-input")) return kAudioHardwareBadObjectError;
    if (object == changing && scenario("input-error")) return kAudioHardwareIllegalOperationError;
    *static_cast<UInt32*>(output) = object == shell || object == listener || crowded(object) ||
      (object == other && std::getenv("MC_TEST_MIC_OTHER_RUNNING")) ||
      (object == changing && scenario("duplicate") && std::getenv("MC_TEST_MIC_OTHER_RUNNING"));
    return noErr;
  }
  return kAudioHardwareUnknownPropertyError;
}
