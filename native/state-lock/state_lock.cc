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
#elif defined(__APPLE__)
#include <sys/event.h>
#endif
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <uv.h>

#if defined(__APPLE__)
#include <signal.h>
#include <sys/sysctl.h>
#endif

#include <chrono>
#include <cstring>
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
  return wrapped;
}

napi_value ReleaseStateLock(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1) {
    return ThrowTypeError(env, "release requires one state ownership handle");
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

  if (ftruncate(handle->fd, 0) != 0 || fsync(handle->fd) != 0) {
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

napi_value RenamePlanEntry(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  int32_t parent;
  bool exchange;
  std::string source, destination;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 4 ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 ||
      !ReadEntry(env, argv[1], &source) || !ReadEntry(env, argv[2], &destination) ||
      napi_get_value_bool(env, argv[3], &exchange) != napi_ok) {
    return ThrowTypeError(env, "renamePlanEntry requires a directory descriptor, two entry names, and an exchange flag");
  }
  int result;
  do {
#ifdef __APPLE__
    result = renameatx_np(parent, source.c_str(), parent, destination.c_str(), exchange ? RENAME_SWAP : RENAME_EXCL);
#else
    result = renameat2(parent, source.c_str(), parent, destination.c_str(), exchange ? RENAME_EXCHANGE : RENAME_NOREPLACE);
#endif
  }
  while (result != 0 && errno == EINTR);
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

struct ReadDirectoryWork {
  int parent;
  int limit;
  int timeout_ms;
  bool strict;
  int error = 0;
  std::vector<std::pair<std::string, int>> entries;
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
    while (work->entries.size() < static_cast<size_t>(work->limit)) {
      if (std::chrono::steady_clock::now() >= deadline) { work->error = ETIMEDOUT; break; }
      errno = 0;
      dirent* entry = readdir(directory);
      if (!entry) { work->error = errno; break; }
      if (!std::strcmp(entry->d_name, ".") || !std::strcmp(entry->d_name, "..")) continue;
      struct stat info;
      if (fstatat(fd, entry->d_name, &info, AT_SYMLINK_NOFOLLOW) != 0) {
        if (!work->strict && errno == ENOENT) continue;
        work->error = errno; break;
      }
      const int type = S_ISDIR(info.st_mode) ? DT_DIR : S_ISREG(info.st_mode) ? DT_REG : DT_UNKNOWN;
      if (work->strict || type != DT_UNKNOWN) {
        work->entries.emplace_back(entry->d_name, type);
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
    const auto& raw_name = work->entries[i].first;
    const napi_status name_status = work->strict
        ? napi_create_buffer_copy(env, raw_name.size(), raw_name.data(), nullptr, &name)
        : napi_create_string_utf8(env, raw_name.data(), raw_name.size(), &name);
    if (name_status != napi_ok) return nullptr;
    napi_get_boolean(env, work->entries[i].second == DT_DIR, &directory);
    napi_set_named_property(env, entry, "name", name);
    napi_set_named_property(env, entry, "directory", directory);
    if (work->entries[i].second == DT_UNKNOWN) {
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
    napi_create_string_utf8(env, work->error == ETIMEDOUT ? "ETIMEDOUT" : "EDIRECTORY", NAPI_AUTO_LENGTH, &code);
    napi_set_named_property(env, error, "code", code);
    napi_reject_deferred(env, work->deferred, error);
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

napi_value ReadPlanDirectoryEntries(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  int32_t parent, limit, timeout_ms;
  bool strict = false;
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || (argc != 3 && argc != 4) ||
      (argc == 4 && napi_get_value_bool(env, argv[3], &strict) != napi_ok) ||
      napi_get_value_int32(env, argv[0], &parent) != napi_ok || parent < 0 ||
      napi_get_value_int32(env, argv[1], &limit) != napi_ok || limit <= 0 ||
      napi_get_value_int32(env, argv[2], &timeout_ms) != napi_ok || timeout_ms <= 0) {
    return ThrowTypeError(env, "readPlanDirectoryEntries requires a directory descriptor, entry limit and time budget");
  }
  const int held = fcntl(parent, F_DUPFD_CLOEXEC, 0);
  if (held < 0) return PlanIoError(env);
  auto* work = new (std::nothrow) ReadDirectoryWork{held, limit, timeout_ms, strict, 0, {}};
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
  ReadDirectoryWork work{parent, limit, timeout_ms, true, 0, {}};
  ReadDirectoryEntries(&work);
  if (work.error) {
    return ThrowSystemError(env, work.error == ETIMEDOUT ? "ETIMEDOUT" : "EDIRECTORY", std::strerror(work.error));
  }
  napi_value result = EncodeDirectoryEntries(env, &work);
  return result ? result : ThrowSystemError(env, "EDIRECTORY", "could not copy directory entry names");
}

struct RemoveDirectoryWork {
  int parent;
  std::string name;
  int error = 0;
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
    napi_create_string_utf8(env, reason.c_str(), reason.size(), &message);
    napi_create_error(env, nullptr, message, &error);
    napi_reject_deferred(env, work->deferred, error);
  } else {
    napi_resolve_deferred(env, work->deferred, Undefined(env));
  }
  napi_delete_async_work(env, work->work);
  delete work;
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
  const int held = fcntl(parent, F_DUPFD_CLOEXEC, 0);
  if (held < 0) return PlanIoError(env);
  auto* work = new (std::nothrow) RemoveDirectoryWork{held, name};
  if (!work) { close(held); return ThrowSystemError(env, "ENOMEM", "could not allocate directory removal"); }
  napi_value promise, resource;
  if (napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, "anchored directory removal", NAPI_AUTO_LENGTH, &resource) != napi_ok ||
      napi_create_async_work(env, nullptr, resource, RemoveDirectoryExecute, RemoveDirectoryComplete, work, &work->work) != napi_ok) {
    close(held); delete work; return ThrowSystemError(env, "EASYNC", "could not schedule filesystem work");
  }
  if (napi_queue_async_work(env, work->work) != napi_ok) {
    napi_delete_async_work(env, work->work); close(held); delete work; return ThrowSystemError(env, "EASYNC", "could not schedule filesystem work");
  }
  return promise;
}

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
      {"voiceProcessBirth", nullptr, VoiceProcessBirth, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"captureProcessLock", nullptr, CaptureProcessLock, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"captureProcessExited", nullptr, CaptureProcessExited, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"hostTimeUs", nullptr, HostTimeUs, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"acquire", nullptr, AcquireStateLock, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"release", nullptr, ReleaseStateLock, nullptr, nullptr, nullptr, napi_default, nullptr},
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
      {"removePlanDirectory", nullptr, RemovePlanDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"processArguments", nullptr, ProcessArguments, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  if (napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) != napi_ok) {
    napi_throw_error(env, nullptr, "could not initialize native state lock addon");
    return nullptr;
  }
  return exports;
}
