#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include <errno.h>
#include <dirent.h>
#include <fcntl.h>
#include <node_api.h>
#include <stdio.h>
#include <sys/file.h>
#include <poll.h>
#if defined(__linux__)
#include <sys/syscall.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#elif defined(__APPLE__)
#include <sys/event.h>
#endif
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <uv.h>

#if defined(__APPLE__)
#include <signal.h>
#include <libproc.h>
#include <Security/Security.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/clonefile.h>
#include <sys/sysctl.h>
#endif

#include <chrono>
#include <cstring>
#include <memory>
#include <mutex>
#include <map>
#include <set>
#include <new>
#include <string>
#include <vector>

namespace {

const napi_type_tag kStateLockHandleTag = {
    0xbedfddbf2a0f416aULL,
    0x8207e506b26bb37eULL,
};

struct StateLockHandle {
  int fd;
  bool active;
};

napi_value Undefined(napi_env env) {
  napi_value result;
  if (napi_get_undefined(env, &result) != napi_ok) return nullptr;
  return result;
}

napi_value ThrowTypeError(napi_env env, const char* message) {
  napi_throw_type_error(env, nullptr, message);
  return nullptr;
}

napi_value ThrowSystemError(napi_env env, const char* code, const std::string& message) {
  napi_value message_value;
  napi_value error;
  napi_value code_value;
  if (napi_create_string_utf8(env, message.c_str(), NAPI_AUTO_LENGTH, &message_value) != napi_ok ||
      napi_create_error(env, nullptr, message_value, &error) != napi_ok ||
      napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value) != napi_ok ||
      napi_set_named_property(env, error, "code", code_value) != napi_ok) {
    napi_throw_error(env, nullptr, message.c_str());
    return nullptr;
  }
  napi_throw(env, error);
  return nullptr;
}

// The kernel records the process birth before exec. Neither a changed executable
// nor a recycled PID can masquerade as an exit of the original process.
napi_value VoiceProcessBirth(napi_env env, napi_callback_info info) {
#if defined(__APPLE__)
  size_t argc = 1;
  napi_value arg, result;
  int32_t pid;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, arg, &pid) != napi_ok || pid <= 0)
    return ThrowTypeError(env, "Expected listener PID");
  int mib[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  struct kinfo_proc process = {};
  size_t size = sizeof(process);
  char boot[64] = {};
  size_t boot_size = sizeof(boot);
  if (sysctl(mib, 4, &process, &size, nullptr, 0) < 0 || size != sizeof(process) ||
      sysctlbyname("kern.bootsessionuuid", boot, &boot_size, nullptr, 0) < 0)
    return ThrowSystemError(env, "EPROCESSIDENTITY", "Cannot read process birth");
  const auto start = process.kp_proc.p_starttime;
  const std::string identity = std::string(boot) + "/" + std::to_string(start.tv_sec) + "/" + std::to_string(start.tv_usec);
  napi_create_string_utf8(env, identity.c_str(), identity.size(), &result);
  return result;
#else
  return ThrowTypeError(env, "Read the Linux process birth from procfs");
#endif
}

// XNU's PROC_PIDUNIQIDENTIFIERINFO includes the immutable original parent
// pidversion (bsd/sys/proc_info_private.h). Older kernels leave it zero.
napi_value HasOriginalParent(napi_env env, napi_callback_info info) {
  bool matches = false;
#if defined(__APPLE__)
  struct UniqueInfo {
    uint8_t executable_uuid[16];
    uint64_t unique_id, parent_unique_id;
    int32_t version, original_parent_version;
    uint64_t reserved[2];
  } child{}, parent{};
  static_assert(sizeof(UniqueInfo) == 56);
  size_t argc = 2;
  napi_value args[2];
  int32_t pid, ppid;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, args[0], &pid) != napi_ok || pid <= 0 ||
      napi_get_value_int32(env, args[1], &ppid) != napi_ok || ppid <= 0)
    return ThrowTypeError(env, "Expected child and parent PIDs");
  constexpr int unique_identity = 17;
  matches = proc_pidinfo(pid, unique_identity, 0, &child, sizeof(child)) == sizeof(child) &&
      proc_pidinfo(ppid, unique_identity, 0, &parent, sizeof(parent)) == sizeof(parent) &&
      child.original_parent_version != 0 && child.original_parent_version == parent.version &&
      child.parent_unique_id == parent.unique_id;
#endif
  napi_value result;
  napi_get_boolean(env, matches, &result);
  return result;
}

// A capture-only listener locks one byte for its private lease. The daemon obtains
// the owner's PID from the kernel and pins that process before handing out capture.
napi_value CaptureProcessLock(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3], result;
  int32_t fd, pid;
  int64_t offset;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3 ||
      napi_get_value_int32(env, argv[0], &fd) != napi_ok || fd < 0 ||
      napi_get_value_int64(env, argv[1], &offset) != napi_ok || offset < 0 ||
      napi_get_value_int32(env, argv[2], &pid) != napi_ok || pid < 0)
    return ThrowTypeError(env, "Expected descriptor, lock offset and listener PID");
  struct flock lock = {};
  lock.l_type = F_WRLCK;
  lock.l_whence = SEEK_SET;
  lock.l_start = offset;
  lock.l_len = 1;
  if (!pid) {
    if (fcntl(fd, F_SETLK, &lock) < 0) return ThrowSystemError(env, "ECAPTURELOCK", "Cannot claim capture lifetime lock");
    return Undefined(env);
  }
  auto owns_lock = [&]() {
    lock.l_type = F_WRLCK;
    return fcntl(fd, F_GETLK, &lock) == 0 && lock.l_type == F_WRLCK &&
      lock.l_pid == pid && lock.l_start == offset && lock.l_len == 1;
  };
  if (!owns_lock()) return ThrowSystemError(env, "ECAPTURELOCK", "Capture lifetime lock owner mismatch");
  int watch = -1;
#if defined(__APPLE__)
  watch = kqueue();
  if (watch >= 0) {
    struct kevent change;
    EV_SET(&change, pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, nullptr);
    if (fcntl(watch, F_SETFD, FD_CLOEXEC) < 0 || kevent(watch, &change, 1, nullptr, 0, nullptr) < 0) {
      close(watch);
      watch = -1;
    }
  }
#elif defined(__linux__) && defined(SYS_pidfd_open)
  watch = syscall(SYS_pidfd_open, pid, 0);
#endif
  if (watch < 0 || !owns_lock()) {
    if (watch >= 0) close(watch);
    return ThrowSystemError(env, "ECAPTUREWATCH", "Cannot verify capture process lifetime");
  }
  napi_create_int32(env, watch, &result);
  return result;
}

napi_value CaptureProcessExited(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, result;
  int32_t fd;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, arg, &fd) != napi_ok || fd < 0)
    return ThrowTypeError(env, "Expected process watch descriptor");
  struct pollfd pfd = {fd, POLLIN, 0};
  napi_get_boolean(env, poll(&pfd, 1, 0) == 1 && (pfd.revents & POLLIN), &result);
  return result;
}

// Watch the held directory itself. Writes to its children (e.g. packed-refs)
// must stay quiet. A temporary move or ownership change invalidates the sample.
napi_value WatchDirectoryIdentity(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, result;
  int32_t fd;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, arg, &fd) != napi_ok || fd < 0)
    return ThrowTypeError(env, "Expected directory descriptor");
#if defined(__APPLE__)
  const int watch = kqueue();
  struct kevent change;
  EV_SET(&change, fd, EVFILT_VNODE, EV_ADD | EV_ONESHOT, NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE | NOTE_ATTRIB, 0, nullptr);
  const bool armed = watch >= 0 && fcntl(watch, F_SETFD, FD_CLOEXEC) == 0 &&
      kevent(watch, &change, 1, nullptr, 0, nullptr) == 0;
#else
  const int watch = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
  const auto path = "/proc/self/fd/" + std::to_string(fd);
  const bool armed = watch >= 0 && inotify_add_watch(watch, path.c_str(), IN_ONLYDIR | IN_MOVE_SELF | IN_DELETE_SELF | IN_ATTRIB) >= 0;
#endif
  if (!armed || napi_create_int32(env, watch, &result) != napi_ok) {
    const std::string message = std::strerror(errno);
    if (watch >= 0) close(watch);
    return ThrowSystemError(env, "EDIRECTORYWATCH", "Cannot watch directory identity: " + message);
  }
  return result;
}

napi_value DirectoryWatchChanged(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, result;
  int32_t fd;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, arg, &fd) != napi_ok || fd < 0)
    return ThrowTypeError(env, "Expected directory watch descriptor");
#if defined(__linux__)
  // IN_ATTRIB also reports named children, including a ref lockfile Git chmods.
  // Inspect the queue at this boundary. A stream of later child events must not
  // keep the sampler draining forever. Self events and queue overflow have no name.
  int pending;
  if (ioctl(fd, FIONREAD, &pending) < 0) return ThrowSystemError(env, "EDIRECTORYWATCH", std::strerror(errno));
  bool changed = false;
  alignas(struct inotify_event) char buffer[4096];
  while (pending > 0 && !changed) {
    const ssize_t count = read(fd, buffer, sizeof(buffer));
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) return ThrowSystemError(env, "EDIRECTORYWATCH", "Cannot read queued directory events");
    for (ssize_t offset = 0; offset < count;) {
      const auto* event = reinterpret_cast<const struct inotify_event*>(buffer + offset);
      if (!event->len) { changed = true; break; }
      offset += sizeof(*event) + event->len;
    }
    pending -= count;
  }
#else
  struct pollfd pfd = {fd, POLLIN, 0};
  int ready;
  do { ready = poll(&pfd, 1, 0); } while (ready < 0 && errno == EINTR);
  if (ready < 0) return ThrowSystemError(env, "EDIRECTORYWATCH", std::strerror(errno));
  const bool changed = ready != 0;
#endif
  napi_get_boolean(env, changed, &result);
  return result;
}

bool ReadString(napi_env env, napi_value value, std::string* output) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return false;
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) return false;
  std::vector<char> bytes(length + 1);
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, value, bytes.data(), bytes.size(), &copied) != napi_ok ||
      copied != length) {
    return false;
  }
  output->assign(bytes.data(), copied);
  return true;
}

bool WriteAll(int fd, const std::string& contents) {
  const char* cursor = contents.data();
  size_t remaining = contents.size();
  while (remaining > 0) {
    const ssize_t written = write(fd, cursor, remaining);
    if (written < 0 && errno == EINTR) continue;
    if (written <= 0) return false;
    cursor += written;
    remaining -= static_cast<size_t>(written);
  }
  return true;
}

void FinalizeStateLock(napi_env, void* data, void*) {
  auto* handle = static_cast<StateLockHandle*>(data);
  if (handle->active) {
    close(handle->fd);
    handle->active = false;
  }
  delete handle;
}

napi_value AcquireStateLock(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2) {
    return ThrowTypeError(env, "acquire requires a lock path and owner metadata");
  }

  std::string path;
  std::string owner;
  if (!ReadString(env, argv[0], &path) || path.empty()) {
    return ThrowTypeError(env, "acquire lock path must be a non-empty string");
  }
  if (!ReadString(env, argv[1], &owner) || owner.empty()) {
    return ThrowTypeError(env, "acquire owner metadata must be a non-empty string");
  }

  const int fd = open(path.c_str(), O_RDWR | O_CREAT | O_CLOEXEC, 0600);
  if (fd < 0) {
    return ThrowSystemError(
        env,
        "ELOCKOPEN",
        std::string("could not open state ownership file: ") + std::strerror(errno));
  }

  if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
    const int lock_errno = errno;
    close(fd);
    if (lock_errno == EWOULDBLOCK || lock_errno == EAGAIN) {
      return ThrowSystemError(env, "ELOCKED", "state ownership is held by another process");
    }
    return ThrowSystemError(
        env,
        "ELOCKACQUIRE",
        std::string("could not acquire state ownership: ") + std::strerror(lock_errno));
  }

  // Read the predecessor after flock succeeds, before replacing its metadata.
  struct stat previous_stat{};
  const bool has_previous_stat = fstat(fd, &previous_stat) == 0;
  char previous_owner[4097];
  const auto previous_size = pread(fd, previous_owner, sizeof(previous_owner), 0);
  if (ftruncate(fd, 0) != 0 || lseek(fd, 0, SEEK_SET) < 0 || !WriteAll(fd, owner) || fsync(fd) != 0) {
    const int write_errno = errno;
    close(fd);
    return ThrowSystemError(
        env,
        "ELOCKWRITE",
        std::string("could not write state ownership metadata: ") + std::strerror(write_errno));
  }

  auto* handle = new (std::nothrow) StateLockHandle{fd, true};
  if (handle == nullptr) {
    close(fd);
    return ThrowSystemError(env, "ELOCKHANDLE", "could not allocate state ownership handle");
  }

  napi_value wrapped;
  if (napi_create_object(env, &wrapped) != napi_ok ||
      napi_type_tag_object(env, wrapped, &kStateLockHandleTag) != napi_ok ||
      napi_wrap(env, wrapped, handle, FinalizeStateLock, nullptr, nullptr) != napi_ok) {
    FinalizeStateLock(env, handle, nullptr);
    return ThrowSystemError(env, "ELOCKHANDLE", "could not create state ownership handle");
  }
  if (previous_size > 0 && static_cast<size_t>(previous_size) < sizeof(previous_owner)) {
    napi_value previous;
    if (has_previous_stat) {
#if defined(__APPLE__)
      const auto modified = previous_stat.st_mtimespec;
#else
      const auto modified = previous_stat.st_mtim;
#endif
      // Round up: the predecessor is known to own the lock by this instant.
      const double acquired_by = modified.tv_sec * 1000.0 + (modified.tv_nsec + 999999) / 1000000;
      napi_value time;
      if (napi_create_double(env, acquired_by, &time) == napi_ok)
        napi_set_named_property(env, wrapped, "previousWrittenAt", time);
    }
    if (napi_create_string_utf8(env, previous_owner, previous_size, &previous) == napi_ok)
      napi_set_named_property(env, wrapped, "previousOwner", previous);
  }
  return wrapped;
}

napi_value ReleaseStateLock(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  std::string released;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1 ||
      (argc == 2 && !ReadString(env, argv[1], &released))) {
    return ThrowTypeError(env, "release requires a state ownership handle and optional handoff metadata");
  }

  bool tagged = false;
  if (napi_check_object_type_tag(env, argv[0], &kStateLockHandleTag, &tagged) != napi_ok || !tagged) {
    return ThrowTypeError(env, "release requires a native state ownership handle");
  }
  StateLockHandle* handle = nullptr;
  if (napi_unwrap(env, argv[0], reinterpret_cast<void**>(&handle)) != napi_ok || handle == nullptr) {
    return ThrowTypeError(env, "release requires a native state ownership handle");
  }
  if (!handle->active) return Undefined(env);

  if (ftruncate(handle->fd, 0) != 0 ||
      (!released.empty() && (lseek(handle->fd, 0, SEEK_SET) < 0 || !WriteAll(handle->fd, released))) ||
      fsync(handle->fd) != 0) {
    return ThrowSystemError(
        env,
        "ELOCKRELEASE",
        std::string("could not clear state ownership metadata: ") + std::strerror(errno));
  }
  if (close(handle->fd) != 0) {
    return ThrowSystemError(
        env,
        "ELOCKRELEASE",
        std::string("could not release state ownership: ") + std::strerror(errno));
  }
  handle->active = false;
  return Undefined(env);
}

#include "checkout_watch.h"

// libuv can report ENOSYS for COPYFILE_FICLONE_FORCE on APFS. Select the
// source by its held descriptor so a pathname swap cannot supply this byte view.
napi_value CloneFileView(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  int32_t fd;
  std::string destination;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, argv[0], &fd) != napi_ok || fd < 0 ||
      !ReadString(env, argv[1], &destination) || destination.find('\0') != std::string::npos) {
    return ThrowTypeError(env, "cloneFileView requires a file descriptor and a destination");
  }
  bool cloned = false;
#if defined(__APPLE__)
  int result;
  do { result = fclonefileat(fd, AT_FDCWD, destination.c_str(), 0); } while (result < 0 && errno == EINTR);
  if (result < 0 && errno != ENOTSUP && errno != EXDEV && errno != ENOSYS && errno != ENOTTY && errno != EINVAL) {
    return ThrowSystemError(env, "ECLONE", std::string("could not clone transcript: ") + std::strerror(errno));
  }
  cloned = result == 0;
#endif
  napi_value value;
  napi_get_boolean(env, cloned, &value);
  return value;
}

// Node's link() follows symlinks on Darwin. linkat with flags=0 preserves the
// private symlink's inode and atomically refuses any occupied destination.
napi_value LinkSymlinkNoReplace(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  std::string source;
  std::string destination;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      !ReadString(env, argv[0], &source) || !ReadString(env, argv[1], &destination) ||
      source.find('\0') != std::string::npos || destination.find('\0') != std::string::npos) {
    return ThrowTypeError(env, "linkSymlinkNoReplace requires two filesystem paths");
  }
  struct stat entry;
  if (lstat(source.c_str(), &entry) != 0) {
    return ThrowSystemError(env, "ELINK", std::string("could not inspect staged symlink: ") + std::strerror(errno));
  }
  if (!S_ISLNK(entry.st_mode)) return ThrowTypeError(env, "publication source must be a symlink");
  int result;
  do { result = linkat(AT_FDCWD, source.c_str(), AT_FDCWD, destination.c_str(), 0); }
  while (result != 0 && errno == EINTR);
  if (result != 0) {
    const int error = errno;
    return ThrowSystemError(env, error == EEXIST ? "EEXIST" : "ELINK",
                           std::string("could not publish staged symlink: ") + std::strerror(error));
  }
  return Undefined(env);
}

// Both operations preserve the destination: exchange retains it at source, and
// exclusive rename refuses an occupied destination, including an empty directory.
int RenameEntriesAt(int from, const std::string& source, int to, const std::string& destination, bool exchange) {
  int result;
  do {
#ifdef __APPLE__
    result = renameatx_np(from, source.c_str(), to, destination.c_str(),
                         exchange ? RENAME_SWAP : RENAME_EXCL);
#else
    result = renameat2(from, source.c_str(), to, destination.c_str(),
                       exchange ? RENAME_EXCHANGE : RENAME_NOREPLACE);
#endif
  } while (result != 0 && errno == EINTR);
  return result;
}

napi_value RenamePaths(napi_env env, napi_callback_info info, bool exchange) {
  size_t argc = 2;
  napi_value argv[2];
  std::string source;
  std::string destination;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      !ReadString(env, argv[0], &source) || !ReadString(env, argv[1], &destination) ||
      source.find('\0') != std::string::npos || destination.find('\0') != std::string::npos) {
    return ThrowTypeError(env, "rename requires two filesystem paths");
  }
  const int result = RenameEntriesAt(AT_FDCWD, source, AT_FDCWD, destination, exchange);
  if (result != 0) {
    const int error = errno;
    return ThrowSystemError(env, error == EEXIST ? "EEXIST" : error == ENOENT ? "ENOENT" : "ERENAME",
                           std::string("could not move publication entry: ") + std::strerror(error));
  }
  return Undefined(env);
}

napi_value ExchangePaths(napi_env env, napi_callback_info info) { return RenamePaths(env, info, true); }
napi_value RenameNoReplace(napi_env env, napi_callback_info info) { return RenamePaths(env, info, false); }

struct FilesystemWork {
  std::string result;
  virtual ~FilesystemWork() = default;
  virtual void resolve(napi_env env) {
    napi_value value = Undefined(env);
    if (!result.empty()) napi_create_string_utf8(env, result.data(), result.size(), &value);
    napi_resolve_deferred(env, deferred, value);
  }
  int error = 0;
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
};

struct ExclusiveRenameWork : FilesystemWork {
  std::string source, destination;
};

void ExclusiveRenameExecute(napi_env, void* data) {
  auto* move = static_cast<ExclusiveRenameWork*>(data);
  if (RenameEntriesAt(AT_FDCWD, move->source, AT_FDCWD, move->destination, false) != 0) move->error = errno;
}

void FilesystemComplete(napi_env env, napi_status status, void* data) {
  auto* move = static_cast<FilesystemWork*>(data);
  if (status == napi_ok && !move->error) {
    move->resolve(env);
  } else {
    const char* reason = move->error ? std::strerror(move->error) : "filesystem worker failed";
    // libuv does not name ESTALE on every supported platform.
    const char* code = move->error == ESTALE ? "ESTALE" :
        move->error ? uv_err_name(uv_translate_sys_error(move->error)) : "EASYNC";
    napi_value message, error, error_code;
    napi_create_string_utf8(env, reason, NAPI_AUTO_LENGTH, &message);
    napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &error_code);
    napi_create_error(env, error_code, message, &error);
    napi_reject_deferred(env, move->deferred, error);
  }
  napi_delete_async_work(env, move->work);
  delete move;
}

napi_value ScheduleFilesystemWork(napi_env env, const char* name, FilesystemWork* move, napi_async_execute_callback execute) {
  napi_value promise, resource;
  if (napi_create_promise(env, &move->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &resource) != napi_ok ||
      napi_create_async_work(env, nullptr, resource, execute, FilesystemComplete,
                             move, &move->work) != napi_ok || napi_queue_async_work(env, move->work) != napi_ok) {
    if (move->work) napi_delete_async_work(env, move->work);
    delete move;
    return ThrowSystemError(env, "EASYNC", "could not schedule filesystem operation");
  }
  return promise;
}

napi_value RenameNoReplaceAsync(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  std::string source, destination;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      !ReadString(env, argv[0], &source) || !ReadString(env, argv[1], &destination) ||
      source.find('\0') != std::string::npos || destination.find('\0') != std::string::npos)
    return ThrowTypeError(env, "exclusive rename requires two filesystem paths");
  auto* move = new (std::nothrow) ExclusiveRenameWork{};
  if (!move) return ThrowSystemError(env, "ENOMEM", "could not allocate exclusive rename");
  move->source = source;
  move->destination = destination;
  return ScheduleFilesystemWork(env, "exclusive rename", move, ExclusiveRenameExecute);
}

// Plan filesystem operations resolve one component at a time from held directory
// descriptors. Never accept a path here: even an intermediate symlink would defeat
// O_NOFOLLOW, which protects only the final component of openat.
bool IsEntry(const std::string& name) {
  return !name.empty() && name != "." && name != ".." &&
      name.find('/') == std::string::npos && name.find('\0') == std::string::npos;
}

bool ReadEntry(napi_env env, napi_value value, std::string* output) {
  return ReadString(env, value, output) && IsEntry(*output);
}

napi_value PlanIoError(napi_env env) {
  const int error = errno;
  const char* code = error == ENOENT ? "ENOENT" : error == EEXIST ? "EEXIST" :
      error == ELOOP ? "ELOOP" : error == ENOTDIR ? "ENOTDIR" : "EPLANIO";
  return ThrowSystemError(env, code, std::string("anchored plan filesystem operation failed: ") + std::strerror(error));
}

napi_value OpenPlanEntry(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  int32_t parent, flags;
  std::string name;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 ||
      !ReadEntry(env, argv[1], &name) || napi_get_value_int32(env, argv[2], &flags) != napi_ok) {
    return ThrowTypeError(env, "openPlanEntry requires a directory descriptor, one entry name, and flags");
  }
  int fd;
  do { fd = openat(parent, name.c_str(), flags | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0600); }
  while (fd < 0 && errno == EINTR);
  if (fd < 0) return PlanIoError(env);
  napi_value result;
  if (napi_create_int32(env, fd, &result) != napi_ok) {
    close(fd);
    return nullptr;
  }
  return result;
}

napi_value OpenPlanDirectory(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  int32_t parent;
  void* bytes;
  size_t length;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 ||
      napi_get_buffer_info(env, argv[1], &bytes, &length) != napi_ok || !length) {
    return ThrowTypeError(env, "openPlanDirectory requires a directory descriptor and one entry name as bytes");
  }
  const std::string name(static_cast<const char*>(bytes), length);
  if (!IsEntry(name)) return ThrowTypeError(env, "invalid directory entry name");
  int fd;
  do { fd = openat(parent, name.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); }
  while (fd < 0 && errno == EINTR);
  if (fd < 0) return PlanIoError(env);
  napi_value result;
  if (napi_create_int32(env, fd, &result) != napi_ok) {
    close(fd);
    return nullptr;
  }
  return result;
}

// Called only in the short-lived Git launcher, where changing cwd affects no daemon thread.
napi_value EnterCheckoutDirectory(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  int32_t fd;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, argv[0], &fd) != napi_ok || fd < 0) {
    return ThrowTypeError(env, "enterCheckoutDirectory requires a directory descriptor");
  }
  if (fchdir(fd) != 0) return PlanIoError(env);
  return Undefined(env);
}

// Node exposes readlink(path), but not readlinkat. Hold the checked parent open while
// reading the literal target so a concurrent parent-to-symlink swap cannot redirect it.
napi_value ReadRepositoryLink(napi_env env, napi_callback_info info) {
  size_t argc = 2, length = 0;
  napi_value argv[2], result;
  int32_t parent;
  void* bytes = nullptr;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 ||
      napi_get_buffer_info(env, argv[1], &bytes, &length) != napi_ok || !length || length > 255) {
    return ThrowTypeError(env, "readRepositoryLink requires a directory descriptor and one name");
  }
  const std::string name(static_cast<char*>(bytes), length);
  if (name == "." || name == ".." || name.find('/') != std::string::npos ||
      name.find('\0') != std::string::npos) return ThrowTypeError(env, "invalid link name");
  std::vector<char> target(256);
  for (;;) {
    ssize_t n = readlinkat(parent, name.c_str(), target.data(), target.size());
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) {
      const int error = errno;
      return ThrowSystemError(env, uv_err_name(uv_translate_sys_error(error)), "could not read repository symlink");
    }
    if (static_cast<size_t>(n) < target.size()) {
      if (napi_create_buffer_copy(env, n, target.data(), nullptr, &result) != napi_ok) return nullptr;
      return result;
    }
    target.resize(target.size() * 2);
  }
}

napi_value MakePlanDirectory(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  int32_t parent;
  std::string name;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 || !ReadEntry(env, argv[1], &name)) {
    return ThrowTypeError(env, "makePlanDirectory requires a directory descriptor and one entry name");
  }
  if (mkdirat(parent, name.c_str(), 0700) != 0 && errno != EEXIST) return PlanIoError(env);
  return Undefined(env);
}

int RenameAt(int parent, const char* source, int destination_parent, const char* destination, bool exchange) {
  int result;
  do {
#ifdef __APPLE__
    result = renameatx_np(parent, source, destination_parent, destination, exchange ? RENAME_SWAP : RENAME_EXCL);
#else
    result = renameat2(parent, source, destination_parent, destination, exchange ? RENAME_EXCHANGE : RENAME_NOREPLACE);
#endif
  }
  while (result != 0 && errno == EINTR);
  return result;
}

// Install a missing snapshot file between held directories. linkat never
// replaces a name, and leaves the sealed candidate complete for recovery.
napi_value LinkMissingEntry(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  int32_t source, destination;
  std::string name;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3 ||
      napi_get_value_int32(env, argv[0], &source) != napi_ok || source < 0 ||
      napi_get_value_int32(env, argv[1], &destination) != napi_ok || destination < 0 || !ReadEntry(env, argv[2], &name))
    return ThrowTypeError(env, "expected source and destination directory descriptors and one entry name");
  if (linkat(source, name.c_str(), destination, name.c_str(), 0) < 0) return PlanIoError(env);
  return Undefined(env);
}

napi_value RenamePlanEntry(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  int32_t parent, destination_parent;
  bool exchange;
  std::string source, destination;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 4 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 ||
      !ReadEntry(env, argv[1], &source) || !ReadEntry(env, argv[2], &destination) ||
      napi_get_value_bool(env, argv[3], &exchange) != napi_ok) {
    return ThrowTypeError(env, "renamePlanEntry requires a directory descriptor, two entry names, and an exchange flag");
  }
  destination_parent = parent;
  if (argc == 5 && (napi_get_value_int32(env, argv[4], &destination_parent) != napi_ok || destination_parent < 0))
    return ThrowTypeError(env, "expected a destination directory descriptor");
  const int result = RenameAt(parent, source.c_str(), destination_parent, destination.c_str(), exchange);
  if (result != 0) return PlanIoError(env);
  return Undefined(env);
}

// Atomic replacement within one held directory. POSIX rename refuses to replace
// a directory with a file and does not follow the destination leaf.
napi_value ReplaceFileEntry(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  int32_t parent;
  std::string source, destination;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 ||
      !ReadEntry(env, argv[1], &source) || !ReadEntry(env, argv[2], &destination)) {
    return ThrowTypeError(env, "replaceFileEntry requires a directory descriptor and two entry names");
  }
  int result;
  do { result = renameat(parent, source.c_str(), parent, destination.c_str()); }
  while (result != 0 && errno == EINTR);
  return result == 0 ? Undefined(env) : PlanIoError(env);
}

napi_value UnlinkPlanEntry(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  int32_t parent;
  bool directory;
  std::string name;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 || !ReadEntry(env, argv[1], &name) ||
      napi_get_value_bool(env, argv[2], &directory) != napi_ok) {
    return ThrowTypeError(env, "unlinkPlanEntry requires a directory descriptor, one entry name, and a directory flag");
  }
  if (unlinkat(parent, name.c_str(), directory ? AT_REMOVEDIR : 0) != 0 && errno != ENOENT) return PlanIoError(env);
  return Undefined(env);
}

napi_value ReadPlanDirectory(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  int32_t parent;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0) {
    return ThrowTypeError(env, "readPlanDirectory requires a directory descriptor");
  }
  // A fresh open description keeps directory offsets independent of the held handle.
  const int fd = openat(parent, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (fd < 0) return PlanIoError(env);
  DIR* directory = fdopendir(fd);
  if (!directory) { const int error = errno; close(fd); errno = error; return PlanIoError(env); }
  std::vector<std::string> names;
  errno = 0;
  while (dirent* entry = readdir(directory)) {
    if (std::strcmp(entry->d_name, ".") && std::strcmp(entry->d_name, "..")) names.emplace_back(entry->d_name);
    errno = 0;
  }
  const int error = errno;
  closedir(directory);
  if (error) { errno = error; return PlanIoError(env); }
  napi_value result;
  if (napi_create_array_with_length(env, names.size(), &result) != napi_ok) return nullptr;
  for (size_t i = 0; i < names.size(); ++i) {
    napi_value name;
    if (napi_create_string_utf8(env, names[i].c_str(), names[i].size(), &name) != napi_ok ||
        napi_set_element(env, result, i, name) != napi_ok) return nullptr;
  }
  return result;
}

// Rename preserves these fields. Recording the full-width values as text avoids
// rounding inode numbers when the inventory passes through JavaScript and SQLite.
std::string RemovalFileIdentity(const struct stat& st, int parent, const char* name) {
#ifdef __APPLE__
  const timespec modified = st.st_mtimespec;
  const auto generation = std::to_string(st.st_birthtimespec.tv_sec) + ":" + std::to_string(st.st_birthtimespec.tv_nsec);
#else
  const timespec modified = st.st_mtim;
  std::string generation;
#if defined(STATX_BTIME) && defined(SYS_statx)
  struct statx extended{};
  if (syscall(SYS_statx, parent, name, AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH, STATX_BTIME, &extended) == 0 &&
      (extended.stx_mask & STATX_BTIME)) {
    generation = std::to_string(extended.stx_btime.tv_sec) + ":" + std::to_string(extended.stx_btime.tv_nsec);
  }
#endif
#endif
  return std::to_string(st.st_dev) + ":" + std::to_string(st.st_ino) + ":" +
      std::to_string(st.st_size) + ":" + std::to_string(modified.tv_sec) + ":" +
      std::to_string(modified.tv_nsec) + ":" + generation;
}

napi_value HeldRemovalFileIdentity(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, result;
  int32_t fd;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, arg, &fd) != napi_ok || fd < 0)
    return ThrowTypeError(env, "heldRemovalFileIdentity requires a file descriptor");
  struct stat st;
  if (fstat(fd, &st) < 0) return PlanIoError(env);
  if (!S_ISREG(st.st_mode)) return ThrowTypeError(env, "expected a regular file");
  const std::string identity = RemovalFileIdentity(st, fd, "");
  if (napi_create_string_utf8(env, identity.c_str(), identity.size(), &result) != napi_ok) return nullptr;
  return result;
}

struct ListedEntry {
  std::string name;
  int type;
  std::string identity;
};

struct ReadDirectoryWork {
  int parent;
  int limit;
  int timeout_ms;
  bool strict;
  bool regular_files_only;
  int error = 0;
  std::vector<ListedEntry> entries;
  std::string prefix{};
  bool prefix_found = false;
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
};

void ReadDirectoryEntries(ReadDirectoryWork* work) {
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(work->timeout_ms);
  const int fd = openat(work->parent, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  DIR* directory = fd < 0 ? nullptr : fdopendir(fd);
  if (!directory) {
    work->error = errno;
    if (fd >= 0) close(fd);
  } else {
    while (work->regular_files_only || !work->prefix.empty() || work->entries.size() < static_cast<size_t>(work->limit)) {
      if (work->prefix.empty() && std::chrono::steady_clock::now() >= deadline) { work->error = ETIMEDOUT; break; }
      errno = 0;
      dirent* entry = readdir(directory);
      if (!entry) { work->error = errno; break; }
      if (!std::strcmp(entry->d_name, ".") || !std::strcmp(entry->d_name, "..")) continue;
      if (!work->prefix.empty()) {
        if (!std::strncmp(entry->d_name, work->prefix.c_str(), work->prefix.size())) { work->prefix_found = true; break; }
        continue;
      }
      // One extra entry disproves the inventory. Reject before stat or allocation.
      if (work->regular_files_only && work->entries.size() >= static_cast<size_t>(work->limit)) {
        work->error = EOVERFLOW; break;
      }
      struct stat info;
      if (fstatat(fd, entry->d_name, &info, AT_SYMLINK_NOFOLLOW) != 0) {
        if (errno == ENOENT && !work->strict && !work->regular_files_only) continue;
        work->error = errno; break;
      }
      const int type = S_ISDIR(info.st_mode) ? DT_DIR : S_ISREG(info.st_mode) ? DT_REG : DT_UNKNOWN;
      if (work->regular_files_only && type != DT_REG) { work->error = EINVAL; break; }
      if (work->strict || type != DT_UNKNOWN) {
        work->entries.push_back({entry->d_name, type, work->regular_files_only ? RemovalFileIdentity(info, fd, entry->d_name) : ""});
      }
    }
    closedir(directory);
  }
}

void ReadDirectoryExecute(napi_env, void* data) {
  auto* work = static_cast<ReadDirectoryWork*>(data);
  ReadDirectoryEntries(work);
  close(work->parent);
  work->parent = -1;
}

napi_value EncodeDirectoryEntries(napi_env env, const ReadDirectoryWork* work) {
  napi_value result;
  if (napi_create_array_with_length(env, work->entries.size(), &result) != napi_ok) return nullptr;
  for (size_t i = 0; i < work->entries.size(); ++i) {
    napi_value entry, name, directory;
    napi_create_object(env, &entry);
    const auto& raw_name = work->entries[i].name;
    const napi_status name_status = work->strict
        ? napi_create_buffer_copy(env, raw_name.size(), raw_name.data(), nullptr, &name)
        : napi_create_string_utf8(env, raw_name.data(), raw_name.size(), &name);
    if (name_status != napi_ok) return nullptr;
    napi_set_named_property(env, entry, "name", name);
    if (work->regular_files_only) {
      napi_value identity;
      if (napi_create_string_utf8(env, work->entries[i].identity.c_str(), NAPI_AUTO_LENGTH, &identity) != napi_ok) return nullptr;
      napi_set_named_property(env, entry, "identity", identity);
    } else {
      napi_get_boolean(env, work->entries[i].type == DT_DIR, &directory);
      napi_set_named_property(env, entry, "directory", directory);
    }
    if (work->entries[i].type == DT_UNKNOWN) {
      napi_value ignored;
      napi_get_boolean(env, true, &ignored);
      napi_set_named_property(env, entry, "ignored", ignored);
    }
    napi_set_element(env, result, i, entry);
  }
  return result;
}

void ReadDirectoryComplete(napi_env env, napi_status status, void* data) {
  auto* work = static_cast<ReadDirectoryWork*>(data);
  if (work->parent >= 0) close(work->parent);
  if (work->error || status != napi_ok) {
    const char* reason = work->error ? std::strerror(work->error) : "filesystem worker failed";
    napi_value message, error, code;
    napi_create_string_utf8(env, reason, NAPI_AUTO_LENGTH, &message);
    napi_create_error(env, nullptr, message, &error);
    napi_create_string_utf8(env, work->error == ETIMEDOUT ? "ETIMEDOUT" : work->error == EOVERFLOW ? "EOVERFLOW" : "EDIRECTORY", NAPI_AUTO_LENGTH, &code);
    napi_set_named_property(env, error, "code", code);
    napi_reject_deferred(env, work->deferred, error);
  } else if (!work->prefix.empty()) {
    napi_value found;
    napi_get_boolean(env, work->prefix_found, &found);
    napi_resolve_deferred(env, work->deferred, found);
  } else {
    napi_value result = EncodeDirectoryEntries(env, work);
    if (result) napi_resolve_deferred(env, work->deferred, result);
    else {
      napi_value message, error;
      napi_create_string_utf8(env, "could not copy directory entry names", NAPI_AUTO_LENGTH, &message);
      napi_create_error(env, nullptr, message, &error);
      napi_reject_deferred(env, work->deferred, error);
    }
  }
  napi_delete_async_work(env, work->work);
  delete work;
}

napi_value QueueDirectoryListing(napi_env env, int parent, int limit, int timeout_ms, bool regular_files_only,
                                 const std::string& prefix = {}, bool strict = false) {
  const int held = fcntl(parent, F_DUPFD_CLOEXEC, 0);
  if (held < 0) return PlanIoError(env);
  auto* work = new (std::nothrow) ReadDirectoryWork{held, limit, timeout_ms, strict, regular_files_only, 0, {}, prefix};
  if (!work) { close(held); return ThrowSystemError(env, "ENOMEM", "could not allocate directory listing"); }
  napi_value promise, resource;
  if (napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, "anchored directory listing", NAPI_AUTO_LENGTH, &resource) != napi_ok ||
      napi_create_async_work(env, nullptr, resource, ReadDirectoryExecute, ReadDirectoryComplete, work, &work->work) != napi_ok) {
    close(held); delete work; return ThrowSystemError(env, "EASYNC", "could not schedule filesystem work");
  }
  if (napi_queue_async_work(env, work->work) != napi_ok) {
    napi_delete_async_work(env, work->work); close(held); delete work; return ThrowSystemError(env, "EASYNC", "could not schedule filesystem work");
  }
  return promise;
}

napi_value ReadPlanDirectoryEntries(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  bool strict = false;
  int32_t parent, limit, timeout_ms;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || (argc != 3 && argc != 4) ||
      (argc == 4 && napi_get_value_bool(env, argv[3], &strict) != napi_ok) ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 ||
      napi_get_value_int32(env, argv[1], &limit) != napi_ok || limit <= 0 ||
      napi_get_value_int32(env, argv[2], &timeout_ms) != napi_ok || timeout_ms <= 0) {
    return ThrowTypeError(env, "readPlanDirectoryEntries requires a directory descriptor, entry limit and time budget");
  }
  return QueueDirectoryListing(env, parent, limit, timeout_ms, false, {}, strict);
}

// Strict checkout scans run on a dedicated JS worker using synchronous I/O.
napi_value ReadPlanDirectoryEntriesStrict(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  int32_t parent, limit, timeout_ms;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 3 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 ||
      napi_get_value_int32(env, argv[1], &limit) != napi_ok || limit <= 0 ||
      napi_get_value_int32(env, argv[2], &timeout_ms) != napi_ok || timeout_ms <= 0) {
    return ThrowTypeError(env, "strict directory listing requires a descriptor, entry limit and time budget");
  }
  ReadDirectoryWork work{parent, limit, timeout_ms, true, false, 0, {}};
  ReadDirectoryEntries(&work);
  if (work.error) {
    return ThrowSystemError(env, work.error == ETIMEDOUT ? "ETIMEDOUT" : "EDIRECTORY", std::strerror(work.error));
  }
  napi_value result = EncodeDirectoryEntries(env, &work);
  return result ? result : ThrowSystemError(env, "EDIRECTORY", "could not copy directory entry names");
}

napi_value HasEntryWithPrefix(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  int32_t parent;
  std::string prefix;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 || !ReadEntry(env, argv[1], &prefix))
    return ThrowTypeError(env, "hasEntryWithPrefix requires a directory descriptor and a name prefix");
  return QueueDirectoryListing(env, parent, 0, 0, false, prefix);
}

// Cleanup needs every name or an error before the first file is removed.
napi_value ReadBoundedRemovalFiles(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  int32_t parent, limit;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, args[0], &parent) != napi_ok || parent < 0 ||
      napi_get_value_int32(env, args[1], &limit) != napi_ok || limit < 0)
    return ThrowTypeError(env, "readBoundedRemovalFiles requires a directory descriptor and an inventory limit");
  return QueueDirectoryListing(env, parent, limit, 60000, true);
}

// A child spawned while this process held the lock can keep its inherited copy for a few ms after
// spawn returns, so wait that out. Threadpool work only: the wait blocks the calling thread.
int LockExclusiveOrFail(int fd) {
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(1);
  for (;;) {
    if (flock(fd, LOCK_EX | LOCK_NB) == 0) return 0;
    if ((errno != EWOULDBLOCK && errno != EAGAIN && errno != EINTR) || std::chrono::steady_clock::now() >= deadline) return -1;
    const struct timespec pause = {0, 1000000};
    nanosleep(&pause, nullptr);
  }
}

bool IsPrivateRemovalGuard(const struct stat& st) {
  return S_ISDIR(st.st_mode) && st.st_uid == geteuid() &&
      ((st.st_mode & 07777) == 0700 || (st.st_mode & 07777) == 0600);
}

// Lock a private guard and open its entries directory. Returns 0 with *entries set, or an errno.
int LockRemovalSlots(int guard, bool wait, int* entries_out) {
  if ((wait ? LockExclusiveOrFail(guard) : flock(guard, LOCK_EX | LOCK_NB)) < 0) return errno;
  if (fchmod(guard, 0700) < 0) return errno;
  struct stat st;
  int entries = -1;
  int failure = 0;
  if (mkdirat(guard, "entries", 0700) < 0 && errno != EEXIST) {
    failure = errno;
  } else {
    entries = openat(guard, "entries", O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (entries < 0 || fstat(entries, &st) < 0) failure = errno;
    else if (st.st_uid != geteuid() || (st.st_mode & 07777) != 0700) failure = EPERM;
  }
  if (fchmod(guard, 0600) < 0) failure = errno;
  if (failure) {
    if (entries >= 0) close(entries);
    return failure;
  }
  *entries_out = entries;
  return 0;
}

// Prevent pathname traversal of the final removal slot while its descriptor
// is in use. A lock on the enclosing directory also covers its permission
// changes across daemon restarts and is released when the caller closes it.
napi_value OpenRemovalSlots(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, result;
  int32_t guard;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, arg, &guard) != napi_ok || guard < 0)
    return ThrowTypeError(env, "openRemovalSlots requires a private directory descriptor");
  struct stat st;
  if (fstat(guard, &st) < 0) return PlanIoError(env);
  if (!IsPrivateRemovalGuard(st)) return ThrowSystemError(env, "EPERM", "expected a private removal directory");
  int entries;
  if (int error = LockRemovalSlots(guard, false, &entries)) {
    errno = error;
    return PlanIoError(env);
  }
  if (napi_create_int32(env, entries, &result) != napi_ok) { close(entries); return nullptr; }
  return result;
}

struct RemovalSlotsWork : FilesystemWork {
  int guard = -1;
  int entries = -1;
  ~RemovalSlotsWork() override { if (entries >= 0) close(entries); }
  void resolve(napi_env env) override {
    napi_value value;
    if (napi_create_int32(env, entries, &value) != napi_ok) value = Undefined(env);
    else entries = -1;
    napi_resolve_deferred(env, deferred, value);
  }
};

void OpenRemovalSlotsExecute(napi_env, void* data) {
  auto* job = static_cast<RemovalSlotsWork*>(data);
  struct stat st;
  if (fstat(job->guard, &st) < 0) job->error = errno;
  else if (!IsPrivateRemovalGuard(st)) job->error = EPERM;
  else job->error = LockRemovalSlots(job->guard, true, &job->entries);
}

// The same lock for a caller that holds it across awaits, where a spawn can inherit it.
// Taken on the threadpool, so waiting out a briefly inherited copy never stalls the event loop.
napi_value OpenRemovalSlotsAsync(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg;
  int32_t guard;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, arg, &guard) != napi_ok || guard < 0)
    return ThrowTypeError(env, "openRemovalSlotsAsync requires a private directory descriptor");
  auto* job = new (std::nothrow) RemovalSlotsWork{};
  if (!job) return ThrowSystemError(env, "ENOMEM", "could not allocate removal slot work");
  job->guard = guard;
  return ScheduleFilesystemWork(env, "open removal slots", job, OpenRemovalSlotsExecute);
}

struct RemoveDirectoryWork {
  int parent;
  std::string name;
  struct stat expected_directory{};
  std::string receipt;
  int error = 0;
  const char* error_code = nullptr;
  int destination = -1;
  std::string leaf_identity{};
  ~RemoveDirectoryWork() { if (destination >= 0) close(destination); }
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
};

// Permission repair is limited to a directory we already hold. Never chmod a path:
// a substituted entry could redirect that operation just as it could redirect removal.
int UnlinkForRemoval(int parent, const std::string& name, int flags) {
  int result = unlinkat(parent, name.c_str(), flags);
  if (result != 0 && errno == EACCES) {
    struct stat info;
    if (fstat(parent, &info) == 0 && fchmod(parent, info.st_mode | S_IRWXU) == 0) {
      result = unlinkat(parent, name.c_str(), flags);
    }
  }
  return result;
}

// All traversal and unlink operations stay relative to held descriptors. A name swapped
// for a symlink is either unlinked as an entry or refused, never followed. The explicit
// stack avoids native stack growth on an agent-created deeply nested tree.
void RemoveDirectoryExecute(napi_env, void* data) {
  auto* work = static_cast<RemoveDirectoryWork*>(data);
  struct Frame { DIR* directory; int parent; std::string name; };
  std::vector<Frame> stack;
  const int root = openat(work->parent, work->name.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (root < 0) {
    if (errno != ENOENT) work->error = errno;
  } else {
    DIR* directory = fdopendir(root);
    if (!directory) { work->error = errno; close(root); }
    else stack.push_back({directory, work->parent, work->name});
  }
  while (!stack.empty() && !work->error) {
    auto& frame = stack.back();
    errno = 0;
    dirent* entry = readdir(frame.directory);
    if (!entry) {
      if (errno) { work->error = errno; break; }
      const int parent = frame.parent;
      const std::string name = frame.name;
      closedir(frame.directory);
      stack.pop_back();
      if (UnlinkForRemoval(parent, name, AT_REMOVEDIR) != 0 && errno != ENOENT) work->error = errno;
      continue;
    }
    if (!std::strcmp(entry->d_name, ".") || !std::strcmp(entry->d_name, "..")) continue;
    const int parent = dirfd(frame.directory);
    const std::string name = entry->d_name;
    const int child = openat(parent, name.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (child >= 0) {
      DIR* directory = fdopendir(child);
      if (!directory) { work->error = errno; close(child); break; }
      stack.push_back({directory, parent, name});
    } else if (errno == ENOTDIR || errno == ELOOP) {
      if (UnlinkForRemoval(parent, name, 0) != 0 && errno != ENOENT) work->error = errno;
    } else if (errno != ENOENT) {
      work->error = errno;
    }
  }
  for (auto& frame : stack) closedir(frame.directory);
  close(work->parent);
  work->parent = -1;
}

#include "cleanup_receipt.h"

void RemoveDirectoryComplete(napi_env env, napi_status status, void* data) {
  auto* work = static_cast<RemoveDirectoryWork*>(data);
  if (work->parent >= 0) close(work->parent);
  if (work->error || status != napi_ok) {
    const std::string reason = work->error ? std::strerror(work->error) : "filesystem worker failed";
    napi_value message, error;
    napi_value code = nullptr;
    if (work->error_code) napi_create_string_utf8(env, work->error_code, NAPI_AUTO_LENGTH, &code);
    napi_create_string_utf8(env, reason.c_str(), reason.size(), &message);
    napi_create_error(env, code, message, &error);
    napi_reject_deferred(env, work->deferred, error);
  } else {
    napi_resolve_deferred(env, work->deferred, Undefined(env));
  }
  napi_delete_async_work(env, work->work);
  delete work;
}

// Atomically take the name out of reach of descriptors to the original
// snapshot. An interrupted move leaves that same private slot for replay.
void StageRemovalFileExecute(napi_env, void* data) {
  auto* w = static_cast<RemoveDirectoryWork*>(data);
  struct stat entry;
  if (fstatat(w->destination, w->receipt.c_str(), &entry, AT_SYMLINK_NOFOLLOW) < 0) {
    if (errno != ENOENT) {
      w->error = errno;
    } else {
      const int file = openat(w->parent, w->name.c_str(), O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
      if (file < 0 || fstat(file, &entry) < 0) w->error = errno;
      else if (!S_ISREG(entry.st_mode) || RemovalFileIdentity(entry, file, "") != w->leaf_identity) w->error = ESTALE;
      else if (RenameAt(w->parent, w->name.c_str(), w->destination, w->receipt.c_str(), false) < 0 ||
               fstatat(w->destination, w->receipt.c_str(), &entry, AT_SYMLINK_NOFOLLOW) < 0) w->error = errno;
      if (file >= 0) close(file);
    }
  }
  if (!w->error && (!S_ISREG(entry.st_mode) || RemovalFileIdentity(entry, w->destination, w->receipt.c_str()) != w->leaf_identity)) {
    // A substitute moved between inspection and rename. Restore only to a
    // vacant name. If occupied, both entries survive for the next retry.
    w->error = RenameAt(w->destination, w->receipt.c_str(), w->parent, w->name.c_str(), false) < 0 ? errno : ESTALE;
  }
  if (w->error) w->error_code = uv_err_name(uv_translate_sys_error(w->error));
}

// Only private sibling names are unlinked. An old descriptor to the snapshot
// cannot change these names between the identity check and unlinkat.
void UnlinkEntryExecute(napi_env, void* data) {
  auto* work = static_cast<RemoveDirectoryWork*>(data);
  const bool directory = S_ISDIR(work->expected_directory.st_mode);
  struct stat entry;
  if (fstatat(work->parent, work->name.c_str(), &entry, AT_SYMLINK_NOFOLLOW) < 0) {
    work->error = errno == ENOENT && !work->leaf_identity.empty() ? 0 : errno;
  } else if (directory && (!S_ISDIR(entry.st_mode) || entry.st_dev != work->expected_directory.st_dev ||
                           entry.st_ino != work->expected_directory.st_ino)) {
    work->error = ESTALE;
  } else if (!directory && (!S_ISREG(entry.st_mode) ||
             RemovalFileIdentity(entry, work->parent, work->name.c_str()) != work->leaf_identity)) {
    work->error = ESTALE;
  } else {
    // In the protected slot, replacing an empty directory consumes it and
    // installs the recorded receipt inode in a single filesystem operation.
    const int result = work->receipt.empty()
        ? unlinkat(work->parent, work->name.c_str(), directory ? AT_REMOVEDIR : 0)
        : renameat(work->parent, work->receipt.c_str(), work->parent, work->name.c_str());
    if (result < 0) work->error = errno;
  }
  if (work->error) work->error_code = work->error == ESTALE ? "ESTALE" : uv_err_name(uv_translate_sys_error(work->error));
}

napi_value QueueRemoval(napi_env env, int parent, const std::string& name, napi_async_execute_callback execute,
                        const struct stat& expected_directory = {}, const std::string& receipt = {},
                        const std::string& leaf_identity = {}, int destination = -1) {
  const int held = fcntl(parent, F_DUPFD_CLOEXEC, 0);
  if (held < 0) return PlanIoError(env);
  auto* work = new (std::nothrow) RemoveDirectoryWork{held, name, expected_directory, receipt};
  if (!work) { close(held); return ThrowSystemError(env, "ENOMEM", "could not allocate directory removal"); }
  work->leaf_identity = leaf_identity;
  if (destination >= 0 && (work->destination = fcntl(destination, F_DUPFD_CLOEXEC, 0)) < 0) {
    const int error = errno; close(held); delete work; errno = error; return PlanIoError(env);
  }
  napi_value promise, resource;
  if (napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, "anchored directory removal", NAPI_AUTO_LENGTH, &resource) != napi_ok ||
      napi_create_async_work(env, nullptr, resource, execute, RemoveDirectoryComplete, work, &work->work) != napi_ok) {
    close(held); delete work; return ThrowSystemError(env, "EASYNC", "could not schedule filesystem work");
  }
  if (napi_queue_async_work(env, work->work) != napi_ok) {
    napi_delete_async_work(env, work->work); close(held); delete work; return ThrowSystemError(env, "EASYNC", "could not schedule filesystem work");
  }
  return promise;
}

napi_value RemovePlanDirectory(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  int32_t parent;
  std::string name;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 || !ReadEntry(env, argv[1], &name)) {
    return ThrowTypeError(env, "removePlanDirectory requires a directory descriptor and one entry name");
  }
  return QueueRemoval(env, parent, name, RemoveDirectoryExecute);
}

napi_value StageRemovalFile(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  int32_t source, destination;
  std::string name, slot, identity;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 5 ||
      napi_get_value_int32(env, argv[0], &source) != napi_ok || source < 0 || !ReadEntry(env, argv[1], &name) ||
      napi_get_value_int32(env, argv[2], &destination) != napi_ok || destination < 0 || !ReadEntry(env, argv[3], &slot) ||
      !ReadString(env, argv[4], &identity) || identity.empty())
    return ThrowTypeError(env, "expected source and private slot descriptors, names and a file identity");
  return QueueRemoval(env, source, name, StageRemovalFileExecute, {}, slot, identity, destination);
}

napi_value RemoveEntryAt(napi_env env, napi_callback_info info, bool replace) {
  size_t argc = 4;
  napi_value argv[4];
  int32_t parent;
  std::string name, receipt;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok ||
      argc != (replace ? 4u : 3u) ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 || !ReadEntry(env, argv[1], &name))
    return ThrowTypeError(env, "expected a directory descriptor and one entry name");
  struct stat expected{};
  std::string identity;
  if (!replace && ReadString(env, argv[2], &identity)) {
    if (identity.empty()) return ThrowTypeError(env, "expected a file identity");
  } else {
    int32_t fd;
    if (napi_get_value_int32(env, argv[2], &fd) != napi_ok || fd < 0)
      return ThrowTypeError(env, "expected an open directory descriptor");
    if (fstat(fd, &expected) < 0) return PlanIoError(env);
    if (!S_ISDIR(expected.st_mode)) return ThrowTypeError(env, "expected directory");
  }
  if (replace && (!ReadEntry(env, argv[3], &receipt) || receipt == name))
    return ThrowTypeError(env, "expected a distinct receipt name");
  return QueueRemoval(env, parent, name, UnlinkEntryExecute, expected, receipt, identity);
}

napi_value UnlinkEntryAt(napi_env env, napi_callback_info info) { return RemoveEntryAt(env, info, false); }
napi_value ReplaceEmptyDirectoryAt(napi_env env, napi_callback_info info) { return RemoveEntryAt(env, info, true); }

#if defined(__APPLE__)
// The service cannot inherit Electron's parent port. Bind the verifier connection to
// a kernel audit token (not a caller-supplied pid) and the running app's identity.
bool DesktopPeer(int fd, pid_t* pid) {
  uid_t uid;
  gid_t gid;
  audit_token_t token{};
  socklen_t size = sizeof(token);
  if (getpeereid(fd, &uid, &gid) != 0 || uid != geteuid() ||
      getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) != 0 || size != sizeof(token)) return false;
  size = sizeof(*pid);
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, pid, &size) != 0 || *pid <= 0 || *pid == getpid()) return false;
  char own[PROC_PIDPATHINFO_MAXSIZE], peer[PROC_PIDPATHINFO_MAXSIZE];
  if (proc_pidpath(getpid(), own, sizeof(own)) <= 0 || proc_pidpath(*pid, peer, sizeof(peer)) <= 0 ||
      std::strcmp(own, peer) != 0) return false;
  CFDataRef audit = CFDataCreate(nullptr, reinterpret_cast<const UInt8*>(&token), sizeof(token));
  if (!audit) return false;
  const void* keys[] = {kSecGuestAttributeAudit};
  const void* values[] = {audit};
  CFDictionaryRef attrs = CFDictionaryCreate(nullptr, keys, values, 1, &kCFTypeDictionaryKeyCallBacks,
                                              &kCFTypeDictionaryValueCallBacks);
  CFRelease(audit);
  if (!attrs) return false;
  SecCodeRef guest = nullptr, self = nullptr;
  SecRequirementRef requirement = nullptr;
  SecStaticCodeRef code = nullptr;
  const bool valid = SecCodeCopySelf(kSecCSDefaultFlags, &self) == errSecSuccess &&
      SecCodeCopyStaticCode(self, kSecCSDefaultFlags, &code) == errSecSuccess &&
      SecCodeCopyDesignatedRequirement(code, kSecCSDefaultFlags, &requirement) == errSecSuccess &&
      SecCodeCopyGuestWithAttributes(nullptr, attrs, kSecCSDefaultFlags, &guest) == errSecSuccess &&
      SecCodeCheckValidity(guest, kSecCSDefaultFlags, requirement) == errSecSuccess;
  if (guest) CFRelease(guest);
  if (requirement) CFRelease(requirement);
  if (code) CFRelease(code);
  if (self) CFRelease(self);
  CFRelease(attrs);
  return valid;
}

napi_value VerifiedDesktopPeer(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1], result;
  int32_t fd;
  pid_t pid = 0;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, argv[0], &fd) != napi_ok || !DesktopPeer(fd, &pid)) return Undefined(env);
  napi_create_int32(env, pid, &result);
  return result;
}
#endif

// One process's argv and environment from the kernel's own record (KERN_PROCARGS2), which is
// what `ps` reads. `ps -E` then joins the entries with unescaped spaces, so a value containing
// " NAME=1" cannot be told from a real NAME entry there; here every entry stays its own string.
// Returns {argv, env} arrays, undefined when the process no longer exists, and null when it
// exists but its arguments cannot be read (another user's process, a zombie). Never logs.
napi_value ProcessArguments(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  int32_t pid;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, argv[0], &pid) != napi_ok || pid < 1) {
    return ThrowTypeError(env, "processArguments requires one positive process id");
  }
#if defined(__APPLE__)
  int argmax_mib[2] = {CTL_KERN, KERN_ARGMAX};
  int argmax = 0;
  size_t argmax_size = sizeof(argmax);
  if (sysctl(argmax_mib, 2, &argmax, &argmax_size, nullptr, 0) != 0 || argmax <= 0) {
    return ThrowSystemError(env, "EPROCARGS", "could not read the kernel argument limit");
  }
  std::vector<char> buffer(static_cast<size_t>(argmax));
  int mib[3] = {CTL_KERN, KERN_PROCARGS2, pid};
  size_t size = buffer.size();
  if (sysctl(mib, 3, buffer.data(), &size, nullptr, 0) != 0) {
    // The kernel answers EINVAL for a vanished pid and for one it will not describe; only
    // kill(0) tells them apart. A live process whose arguments are unreadable is null.
    if (kill(pid, 0) != 0 && errno == ESRCH) return Undefined(env);
    napi_value null_value;
    napi_get_null(env, &null_value);
    return null_value;
  }
  if (size < sizeof(int)) return ThrowSystemError(env, "EPROCARGS", "the kernel returned a truncated argument record");
  int count;
  std::memcpy(&count, buffer.data(), sizeof(int));
  const char* cursor = buffer.data() + sizeof(int);
  const char* end = buffer.data() + size;
  // The executable path, then NUL padding, then argc argument strings, then the environment.
  while (cursor < end && *cursor) cursor++;
  while (cursor < end && !*cursor) cursor++;
  napi_value result, argv_array, env_array;
  if (napi_create_object(env, &result) != napi_ok || napi_create_array(env, &argv_array) != napi_ok ||
      napi_create_array(env, &env_array) != napi_ok) {
    return ThrowSystemError(env, "ENOMEM", "could not allocate the argument record");
  }
  uint32_t argv_length = 0, env_length = 0;
  while (cursor < end) {
    const char* entry = cursor;
    while (cursor < end && *cursor) cursor++;
    if (cursor == end) break;  // An unterminated tail is not a complete entry.
    const size_t length = static_cast<size_t>(cursor - entry);
    cursor++;
    const bool in_argv = argv_length < static_cast<uint32_t>(count);
    if (!in_argv && length == 0) break;  // The environment ends at its first empty string.
    napi_value value;
    if (napi_create_string_utf8(env, entry, length, &value) != napi_ok ||
        napi_set_element(env, in_argv ? argv_array : env_array, in_argv ? argv_length++ : env_length++, value) != napi_ok) {
      return ThrowSystemError(env, "ENOMEM", "could not allocate the argument record");
    }
  }
  if (argv_length != static_cast<uint32_t>(count)) {
    return ThrowSystemError(env, "EPROCARGS", "the kernel returned a truncated argument record");
  }
  if (napi_set_named_property(env, result, "argv", argv_array) != napi_ok ||
      napi_set_named_property(env, result, "env", env_array) != napi_ok) {
    return ThrowSystemError(env, "ENOMEM", "could not allocate the argument record");
  }
  return result;
#else
  return ThrowSystemError(env, "ENOTSUP", "processArguments is only available on macOS");
#endif
}

// The coalitions a process belongs to, from the kernel's own record: {resource, jetsam}, or null when
// the kernel gives none (the process exited, or is not this user's). macOS puts every process an app
// starts into that app's coalition and never takes one out - not when its parent exits, not at
// `setsid()` - and LaunchServices reports the jetsam coalition id as the app's `coalition:` in
// `lsappinfo list`. That listing is not a membership test: it names at most the first 80 members of a
// live app, so a long-running app's newest processes are missing from it. This answers per pid, for
// Apple's own binaries (`zsh`, `git`, `ssh`) as for anything else.
//
// PROC_PIDCOALITIONINFO is flavor 20 in XNU's proc_info.h, which the public SDK does not carry.
napi_value ProcessCoalition(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  int32_t pid;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, argv[0], &pid) != napi_ok || pid < 1) {
    return ThrowTypeError(env, "processCoalition requires one positive process id");
  }
#if defined(__APPLE__)
  struct CoalitionInfo {
    uint64_t coalition_id[2];  // COALITION_TYPE_RESOURCE, COALITION_TYPE_JETSAM
    uint64_t reserved[3];
  } coalitions{};
  static_assert(sizeof(CoalitionInfo) == 40);
  constexpr int coalition_info = 20;
  if (proc_pidinfo(pid, coalition_info, 0, &coalitions, sizeof(coalitions)) != static_cast<int>(sizeof(coalitions))) {
    napi_value null_value;
    napi_get_null(env, &null_value);
    return null_value;
  }
  napi_value result, resource, jetsam;
  if (napi_create_object(env, &result) != napi_ok ||
      napi_create_int64(env, static_cast<int64_t>(coalitions.coalition_id[0]), &resource) != napi_ok ||
      napi_create_int64(env, static_cast<int64_t>(coalitions.coalition_id[1]), &jetsam) != napi_ok ||
      napi_set_named_property(env, result, "resource", resource) != napi_ok ||
      napi_set_named_property(env, result, "jetsam", jetsam) != napi_ok) {
    return ThrowSystemError(env, "ENOMEM", "could not allocate the coalition record");
  }
  return result;
#else
  return ThrowSystemError(env, "ENOTSUP", "processCoalition is only available on macOS");
#endif
}

napi_value HostTimeUs(napi_env env, napi_callback_info) {
#if defined(__APPLE__)
  // The Core Audio host clock (mach_absolute_time) excludes system sleep.
  const auto micros = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000;
#else
  struct timespec now;
  if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) {
    return ThrowSystemError(env, "ECLOCK", std::strerror(errno));
  }
  const auto micros = now.tv_sec * INT64_C(1000000) + now.tv_nsec / 1000;
#endif
  napi_value value;
  if (napi_create_int64(env, micros, &value) != napi_ok) return nullptr;
  return value;
}

}  // namespace

NAPI_MODULE_INIT() {
  napi_property_descriptor properties[] = {
      {"hasOriginalParent", nullptr, HasOriginalParent, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"voiceProcessBirth", nullptr, VoiceProcessBirth, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"captureProcessLock", nullptr, CaptureProcessLock, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"captureProcessExited", nullptr, CaptureProcessExited, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"hostTimeUs", nullptr, HostTimeUs, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"acquire", nullptr, AcquireStateLock, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"release", nullptr, ReleaseStateLock, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"openCheckoutWatch", nullptr, OpenCheckoutWatch, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"watchCheckoutPath", nullptr, WatchCheckoutPath, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"checkoutWatchRevision", nullptr, CheckoutWatchRevision, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"closeCheckoutWatch", nullptr, CloseCheckoutWatch, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"cloneFileView", nullptr, CloneFileView, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"linkSymlinkNoReplace", nullptr, LinkSymlinkNoReplace, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"exchangePaths", nullptr, ExchangePaths, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"renameNoReplace", nullptr, RenameNoReplace, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readPublicationIntent", nullptr, ReadPublicationIntent, nullptr, nullptr, nullptr, napi_default_method, nullptr},
      {"openPublicationFile", nullptr, OpenPublicationFile, nullptr, nullptr, nullptr, napi_default_method, nullptr},
      {"moveStagedPublicationAsync", nullptr, MoveStagedPublicationAsync, nullptr, nullptr, nullptr, napi_default_method, nullptr},
      {"checkCleanupAccess", nullptr, CheckCleanupAccess, nullptr, nullptr, nullptr, napi_default_method, nullptr},
      {"bindCleanupJournal", nullptr, BindCleanupJournal, nullptr, nullptr, nullptr, napi_default_method, nullptr},
      {"sealCleanupInventory", nullptr, SealCleanupInventory, nullptr, nullptr, nullptr, napi_default_method, nullptr},
      {"removeCleanupPayload", nullptr, RemoveCleanupPayload, nullptr, nullptr, nullptr, napi_default_method, nullptr},
      {"prepareCleanupReceipt", nullptr, PrepareCleanupReceipt, nullptr, nullptr, nullptr, napi_default_method, nullptr},
      {"finalizeCleanupReceipt", nullptr, FinishCleanupReceipt, nullptr, nullptr, nullptr, napi_default_method, nullptr},
      {"renameNoReplaceAsync", nullptr, RenameNoReplaceAsync, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"watchDirectoryIdentity", nullptr, WatchDirectoryIdentity, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"directoryWatchChanged", nullptr, DirectoryWatchChanged, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readRepositoryLink", nullptr, ReadRepositoryLink, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"openPlanEntry", nullptr, OpenPlanEntry, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"openPlanDirectory", nullptr, OpenPlanDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"enterCheckoutDirectory", nullptr, EnterCheckoutDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"makePlanDirectory", nullptr, MakePlanDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"renamePlanEntry", nullptr, RenamePlanEntry, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceFileEntry", nullptr, ReplaceFileEntry, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"unlinkPlanEntry", nullptr, UnlinkPlanEntry, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readPlanDirectory", nullptr, ReadPlanDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readPlanDirectoryEntries", nullptr, ReadPlanDirectoryEntries, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readPlanDirectoryEntriesStrict", nullptr, ReadPlanDirectoryEntriesStrict, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"heldRemovalFileIdentity", nullptr, HeldRemovalFileIdentity, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readBoundedRemovalFiles", nullptr, ReadBoundedRemovalFiles, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"hasEntryWithPrefix", nullptr, HasEntryWithPrefix, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"linkMissingEntry", nullptr, LinkMissingEntry, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"stageRemovalFile", nullptr, StageRemovalFile, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"openRemovalSlots", nullptr, OpenRemovalSlots, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"openRemovalSlotsAsync", nullptr, OpenRemovalSlotsAsync, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"unlinkEntryAt", nullptr, UnlinkEntryAt, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceEmptyDirectoryAt", nullptr, ReplaceEmptyDirectoryAt, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"removePlanDirectory", nullptr, RemovePlanDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
#if defined(__APPLE__)
      {"verifiedDesktopPeer", nullptr, VerifiedDesktopPeer, nullptr, nullptr, nullptr, napi_default, nullptr},
#endif
      {"processArguments", nullptr, ProcessArguments, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"processCoalition", nullptr, ProcessCoalition, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  if (napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) != napi_ok) {
    napi_throw_error(env, nullptr, "could not initialize native state lock addon");
    return nullptr;
  }
  return exports;
}
