// Included in state_lock.cc alongside the async filesystem work and rename bindings.
struct CleanupFd {
  int fd;
  explicit CleanupFd(int value) : fd(value) {}
  ~CleanupFd() { if (fd >= 0) close(fd); }
  CleanupFd(const CleanupFd&) = delete;
  CleanupFd& operator=(const CleanupFd&) = delete;
};

// macOS can give a volume another device number at each boot. Every key in a
// cleanup journal uses the number recorded in its ticket, so while a worker
// replays that ticket it reads the store's current device as the recorded one.
// Any other disk maps to a value no key can hold, including a disk that has
// since been given the recorded number.
struct DeviceScope {
  static constexpr uint64_t kOtherDisk = UINT64_MAX;
  static thread_local const DeviceScope* active;
  const uint64_t current, recorded;
  DeviceScope(const struct stat& store, uint64_t ticket)
      : current(static_cast<uint64_t>(store.st_dev)), recorded(ticket) { active = this; }
  ~DeviceScope() { active = nullptr; }
  DeviceScope(const DeviceScope&) = delete;
  DeviceScope& operator=(const DeviceScope&) = delete;
};
thread_local const DeviceScope* DeviceScope::active = nullptr;

uint64_t RecordedDevice(dev_t device) {
  const auto value = static_cast<uint64_t>(device);
  if (!DeviceScope::active) return value;
  return value == DeviceScope::active->current ? DeviceScope::active->recorded : DeviceScope::kOtherDisk;
}

struct CleanupIdentity {
  uint64_t dev, ino;
  std::string key() const { return std::to_string(dev) + "." + std::to_string(ino); }
  bool sameInode(const struct stat& st) const {
    return RecordedDevice(st.st_dev) == dev && st.st_ino == ino;
  }
  bool matches(const struct stat& st) const {
    return S_ISDIR(st.st_mode) && sameInode(st);
  }
};

constexpr int kCleanupDirectory = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;

// Keep both the lookup and the returned file bound to the caller's open source.
struct PublicationFileWork : FilesystemWork {
  std::string name;
  CleanupFd directory{-1}, file{-1};
  void resolve(napi_env env) override {
    napi_value fd;
    if (napi_create_int32(env, file.fd, &fd) == napi_ok &&
        napi_resolve_deferred(env, deferred, fd) == napi_ok) file.fd = -1;
  }
};

void OpenPublicationFileExecute(napi_env, void* data) {
  auto* job = static_cast<PublicationFileWork*>(data);
  CleanupFd directory(job->directory.fd);
  job->directory.fd = -1;
  do { job->file.fd = openat(directory.fd, job->name.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK); }
  while (job->file.fd < 0 && errno == EINTR);
  if (job->file.fd < 0) job->error = errno;
}

napi_value OpenPublicationFile(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  int32_t directory;
  std::string name;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_value_int32(env, args[0], &directory) != napi_ok || directory < 0 || !ReadEntry(env, args[1], &name))
    return ThrowTypeError(env, "expected a publication directory descriptor and one file name");
  auto* job = new (std::nothrow) PublicationFileWork{};
  if (!job) return ThrowSystemError(env, "ENOMEM", "could not allocate publication file work");
  job->name = std::move(name);
  job->directory.fd = fcntl(directory, F_DUPFD_CLOEXEC, 0);
  if (job->directory.fd < 0) {
    const int error = errno;
    delete job;
    return ThrowSystemError(env, uv_err_name(uv_translate_sys_error(error)), "could not hold publication directory");
  }
  return ScheduleFilesystemWork(env, "open publication file", job, OpenPublicationFileExecute);
}

bool ReadCleanupId(napi_env env, napi_value arg, uint64_t* value) {
  bool lossless;
  return napi_get_value_bigint_uint64(env, arg, value, &lossless) == napi_ok && lossless;
}

int CheckDirectoryIdentity(int fd, const CleanupIdentity& expected) {
  struct stat st;
  if (fd < 0 || fstat(fd, &st) < 0) return errno;
  return expected.matches(st) ? 0 : ESTALE;
}

int CheckStagingOwner(int staging, const CleanupIdentity& directory, const CleanupIdentity& owner) {
  if (int error = CheckDirectoryIdentity(staging, directory)) return error;
  struct stat marker;
  if (fstatat(staging, "owner.json", &marker, AT_SYMLINK_NOFOLLOW) < 0) return errno;
  return S_ISREG(marker.st_mode) && owner.sameInode(marker) ? 0 : ESTALE;
}

struct StagingWork : FilesystemWork {
  std::string pending;
  CleanupIdentity directory, owner;
};

int ReadStagedIntent(StagingWork& job) {
  CleanupFd dir(open(job.pending.c_str(), kCleanupDirectory));
  if (int error = CheckStagingOwner(dir.fd, job.directory, job.owner)) return error;
  struct stat entry;
  if (fstatat(dir.fd, "promotion", &entry, AT_SYMLINK_NOFOLLOW) < 0) return errno == ENOENT ? 0 : errno;
  if (!S_ISREG(entry.st_mode)) return EINVAL;
  CleanupFd intent(openat(dir.fd, "promotion", O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK));
  if (intent.fd < 0) return errno;
  struct stat opened;
  if (fstat(intent.fd, &opened) < 0) return errno;
  if (!S_ISREG(opened.st_mode) || entry.st_dev != opened.st_dev || entry.st_ino != opened.st_ino) return ESTALE;
  // The writer stores a hex SHA-256 digest. Probe one extra byte to reject trailing data.
  char bytes[65];
  size_t used = 0;
  while (used < sizeof(bytes)) {
    const ssize_t count = read(intent.fd, bytes + used, sizeof(bytes) - used);
    if (count < 0 && errno == EINTR) continue;
    if (count < 0) return errno;
    if (!count) break;
    used += static_cast<size_t>(count);
  }
  if (used != 64) return EINVAL;
  if (fstatat(dir.fd, "promotion", &entry, AT_SYMLINK_NOFOLLOW) < 0) return errno;
  if (entry.st_dev != opened.st_dev || entry.st_ino != opened.st_ino) return ESTALE;
  job.result.assign(bytes, used);
  return 0;
}

void ReadPublicationIntentExecute(napi_env, void* data) {
  auto* job = static_cast<StagingWork*>(data);
  job->error = ReadStagedIntent(*job);
}

napi_value ReadPublicationIntent(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value args[5];
  auto* job = new (std::nothrow) StagingWork{};
  if (!job) return ThrowSystemError(env, "ENOMEM", "could not allocate publication intent read");
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 5 ||
      !ReadString(env, args[0], &job->pending) || job->pending.empty() || job->pending.find('\0') != std::string::npos ||
      !ReadCleanupId(env, args[1], &job->directory.dev) || !ReadCleanupId(env, args[2], &job->directory.ino) ||
      !ReadCleanupId(env, args[3], &job->owner.dev) || !ReadCleanupId(env, args[4], &job->owner.ino)) {
    delete job;
    return ThrowTypeError(env, "invalid repository publication intent arguments");
  }
  return ScheduleFilesystemWork(env, "read repository publication intent", job, ReadPublicationIntentExecute);
}

// The caller holds the checked source and records its identity before queueing the
// move. Check the destination as well: the source name can change during rename.
int MovePublicationEntry(const std::string& digest, const std::string& pending, int staging,
                         const CleanupIdentity& directory, const CleanupIdentity& owner,
                         const std::string& operation, const CleanupIdentity& source) {
  if (int error = CheckStagingOwner(staging, directory, owner)) return error;
  struct stat st;
  if (lstat(pending.c_str(), &st) < 0) return errno;
  if (!directory.matches(st)) return ESTALE;
  const bool rollback = operation == "rollback";
  if (!rollback && operation != "install") return EINVAL;
  const int from = rollback ? AT_FDCWD : staging, to = rollback ? staging : AT_FDCWD;
  const std::string before = rollback ? digest : "artifact", after = rollback ? "artifact" : digest;
  if (fstatat(from, before.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
  if (!source.matches(st)) return ESTALE;
  if (RenameEntriesAt(from, before, to, after, false) < 0) return errno;
  if (fstatat(to, after.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return ESTALE;
  if (source.matches(st)) return 0;
  RenameEntriesAt(to, after, from, before, false);
  return ESTALE;
}

struct PublicationMoveWork : StagingWork {
  std::string digest, operation;
  CleanupIdentity source{};
  CleanupFd staging{-1};
};

void PublicationMoveExecute(napi_env, void* data) {
  auto* job = static_cast<PublicationMoveWork*>(data);
  CleanupFd staging(job->staging.fd);
  job->staging.fd = -1;
  job->error = MovePublicationEntry(job->digest, job->pending, staging.fd, job->directory, job->owner, job->operation, job->source);
}

napi_value MoveStagedPublicationAsync(napi_env env, napi_callback_info info) {
  size_t argc = 10;
  napi_value args[10];
  int32_t staging;
  auto* job = new (std::nothrow) PublicationMoveWork{};
  if (!job) return ThrowSystemError(env, "ENOMEM", "could not allocate repository publication work");
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 10 ||
      !ReadString(env, args[0], &job->digest) || job->digest.empty() || job->digest.find('\0') != std::string::npos ||
      !ReadString(env, args[1], &job->pending) || job->pending.empty() || job->pending.find('\0') != std::string::npos ||
      napi_get_value_int32(env, args[2], &staging) != napi_ok || staging < 0 || !ReadString(env, args[3], &job->operation) ||
      !ReadCleanupId(env, args[4], &job->directory.dev) || !ReadCleanupId(env, args[5], &job->directory.ino) ||
      !ReadCleanupId(env, args[6], &job->owner.dev) || !ReadCleanupId(env, args[7], &job->owner.ino) ||
      (!ReadCleanupId(env, args[8], &job->source.dev) || !ReadCleanupId(env, args[9], &job->source.ino))) {
    delete job;
    return ThrowTypeError(env, "invalid repository publication move arguments");
  }
  // Own the descriptor while queued, even if a caller closes or reuses its fd.
  job->staging.fd = fcntl(staging, F_DUPFD_CLOEXEC, 0);
  if (job->staging.fd < 0) {
    const int error = errno;
    delete job;
    return ThrowSystemError(env, uv_err_name(uv_translate_sys_error(error)), "could not retain staging descriptor");
  }
  return ScheduleFilesystemWork(env, "move repository publication", job, PublicationMoveExecute);
}

// Recovery can find the original without its marker only after the payload
// was emptied. Never discard the last ownership proof if any payload remains.
int CheckCleanupContents(int fd, bool owner, bool receipt) {
  int scan = openat(fd, ".", kCleanupDirectory);
  if (scan < 0) return errno;
  DIR* dir = fdopendir(scan);
  if (!dir) { int error = errno; close(scan); return error; }
  int error = 0;
  for (;;) {
    errno = 0;
    dirent* entry = readdir(dir);
    if (!entry) { error = errno; break; }
    const char* name = entry->d_name;
    if (strcmp(name, ".") && strcmp(name, "..") && !(owner && !strcmp(name, "owner.json")) &&
        !(receipt && !strcmp(name, ".receipt"))) { error = ENOTEMPTY; break; }
  }
  closedir(dir);
  return error;
}

// Mode bits alone do not exclude a privileged worker or an ACL search grant.
// Require denial for the effective credentials and for a real lookup of the
// protected child with the credentials used by the descriptor-relative renames.
int CheckCleanupSearchBarrier(int directory, const char* child) {
  if (faccessat(directory, ".", X_OK, AT_EACCESS) == 0) return EACCES;
  if (errno != EACCES) return errno;
  struct stat st;
  if (fstatat(directory, child, &st, AT_SYMLINK_NOFOLLOW) == 0) return EACCES;
  return errno == EACCES ? 0 : errno;
}

template <class Operation>
int WithCleanupEntries(int parent, Operation operation) {
  constexpr int directory = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
  CleanupFd root(openat(parent, "..", directory));
  if (root.fd < 0) return errno;
  // The outer directory is a search-permission barrier. The service retains a
  // descriptor to its writable child, so no pathname through the barrier can
  // replace an entry between its identity check and the destructive syscall.
  // flock serializes opening the barrier, including during restart recovery.
  const char* gate_name = ".repository-cleanup";
  if (mkdirat(root.fd, gate_name, 0700) < 0 && errno != EEXIST) return errno;
  CleanupFd gate(openat(root.fd, gate_name, directory));
  if (gate.fd < 0 || LockExclusiveOrFail(gate.fd) < 0) return errno;
  struct stat gate_stat;
  if (fstat(gate.fd, &gate_stat) < 0) return errno;
  if (gate_stat.st_uid != geteuid() || (gate_stat.st_mode & 0077)) return EACCES;
  if (fchmod(gate.fd, 0700) < 0) return errno;
  if (mkdirat(gate.fd, "entries", 0700) < 0 && errno != EEXIST) return errno;
  CleanupFd work(openat(gate.fd, "entries", directory));
  if (work.fd < 0 || fchmod(gate.fd, 0600) < 0) return errno;
  struct stat enclosing, work_stat;
  int error = 0;
  if (fstat(work.fd, &work_stat) < 0 || fstatat(work.fd, "..", &enclosing, 0) < 0) error = errno;
  else if (work_stat.st_uid != geteuid() || (work_stat.st_mode & 0077)) error = EACCES;
  else if (enclosing.st_dev != gate_stat.st_dev || enclosing.st_ino != gate_stat.st_ino) error = ESTALE;
  else if (int access = CheckCleanupSearchBarrier(gate.fd, "entries")) error = access;
  else if (fsync(root.fd) < 0 || fsync(gate.fd) < 0) error = errno;
  else error = operation(work.fd);
  if (fchmod(gate.fd, 0700) < 0 && !error) error = errno;
  return error;
}

struct CleanupAccessWork : FilesystemWork {
  std::string parent;
};

void CheckCleanupAccessExecute(napi_env, void* data) {
  auto* job = static_cast<CleanupAccessWork*>(data);
  CleanupFd parent(open(job->parent.c_str(), kCleanupDirectory));
  job->error = parent.fd < 0 ? errno : WithCleanupEntries(parent.fd, [](int) { return 0; });
}

napi_value CheckCleanupAccess(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  auto* job = new (std::nothrow) CleanupAccessWork{};
  if (!job) return ThrowSystemError(env, "ENOMEM", "could not allocate cleanup access check");
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 1 ||
      !ReadString(env, args[0], &job->parent) || job->parent.empty() || job->parent.find('\0') != std::string::npos) {
    delete job;
    return ThrowTypeError(env, "expected an allocation namespace for the cleanup access check");
  }
  return ScheduleFilesystemWork(env, "check repository cleanup access", job, CheckCleanupAccessExecute);
}
enum class ReceiptSourceOperation { Prepare, Open, CheckSeal, Retire };
int AccessReceiptSource(int work, const std::string& name, const struct stat& marker,
                        ReceiptSourceOperation operation, CleanupFd& source);

#include "cleanup_payload.h"

enum class PayloadOperation { Bind, Observe, Remove, Prepare };

struct CleanupPayloadWork : FilesystemWork {
  PayloadOperation operation;
  std::string path, name, expected_journal, expected_inventory;
  bool create_journal = false, create_inventory = false, allow_payload = false;
  CleanupIdentity directory, owner;
};

int CleanPayload(CleanupPayloadWork& job) {
  const auto slash = job.path.rfind('/');
  if (slash == std::string::npos) return EINVAL;
  const auto captured = job.path.substr(slash + 1);
  CleanupFd parent(open(job.path.substr(0, slash).c_str(), kCleanupDirectory));
  struct stat store;
  if (parent.fd < 0 || fstat(parent.fd, &store) < 0) return errno;
  const DeviceScope scope(store, job.directory.dev);
  CleanupFd dir(openat(parent.fd, captured.c_str(), kCleanupDirectory));
  if (int error = CheckDirectoryIdentity(dir.fd, job.directory)) return error;
  struct stat marker;
  const bool owned = fstatat(dir.fd, "owner.json", &marker, AT_SYMLINK_NOFOLLOW) == 0;
  if (!owned && errno != ENOENT) return errno;
  if (owned && (!S_ISREG(marker.st_mode) || !job.owner.sameInode(marker))) return ESTALE;
  return WithCleanupEntries(parent.fd, [&](int work) {
    const bool bind = job.operation == PayloadOperation::Bind;
    if (job.operation == PayloadOperation::Remove && !owned) return ESTALE;
    const std::string vault = captured + ".payload";
    CleanupFd journal(-1);
    struct stat journal_stat;
    if (bind) {
      if (int error = OpenPayloadJournal(work, vault, job.owner.key(), job.create_journal, journal)) return error;
      if (fstat(journal.fd, &journal_stat) < 0) return errno;
      job.result = PayloadKey(journal_stat);
      return 0;
    }
    // A bound ticket names an already published journal. Verify the private
    // issuance and the actual descriptor without creating or publishing anything.
    std::string slot, issued;
    if (int error = ReadDirectoryIssuance(work, vault + ".identity", job.owner.key() + "/", slot, issued)) return error;
    if (issued != job.expected_journal) return ESTALE;
    journal.fd = openat(work, vault.c_str(), kCleanupDirectory);
    if (journal.fd < 0 || fstat(journal.fd, &journal_stat) < 0) return errno;
    if (PayloadKey(journal_stat) != job.expected_journal) return ESTALE;
    struct stat inventory;
    if (job.operation == PayloadOperation::Observe) {
      if (!owned || !job.allow_payload) {
        if (int error = CheckCleanupContents(dir.fd, owned, true)) return error;
      }
      if (int error = ProcessCleanupPayload(journal.fd, dir.fd, "", true, job.create_inventory)) return error;
      if (fsync(journal.fd) < 0 || fstatat(journal.fd, "observed", &inventory, AT_SYMLINK_NOFOLLOW) < 0) return errno;
      if (!S_ISLNK(inventory.st_mode)) return ESTALE;
      job.result = PayloadKey(inventory);
      return 0;
    }
    if (fstatat(journal.fd, "observed", &inventory, AT_SYMLINK_NOFOLLOW) < 0) return errno;
    if (!S_ISLNK(inventory.st_mode) || PayloadKey(inventory) != job.expected_inventory) return ESTALE;
    if (job.operation == PayloadOperation::Prepare) {
      if (int error = CheckCleanupContents(dir.fd, owned, true)) return error;
    }
    if (int error = ProcessCleanupPayload(journal.fd, dir.fd, job.name, false, false)) return error;
    if (job.operation != PayloadOperation::Prepare) return 0;
    CleanupFd receipt(-1);
    const std::string prefix = job.owner.key() + "/" + job.directory.key() + "/";
    std::string bound;
    if (int error = InventoryReceiptPrefix(journal.fd, prefix, bound)) return error;
    if (int error = OpenIssuedDirectory(work, vault + ".mint", journal.fd, "issued", bound,
                                        dir.fd, ".receipt", true, receipt, job.result)) return error;
    if (int error = CheckCleanupContents(receipt.fd, false, false)) return error;
    if (!owned) return 0;
    if (fstatat(dir.fd, "owner.json", &marker, AT_SYMLINK_NOFOLLOW) < 0) return errno;
    if (!job.owner.sameInode(marker)) return ESTALE;
    return unlinkat(dir.fd, "owner.json", 0) < 0 || fsync(dir.fd) < 0 ? errno : 0;
  });
}

void CleanupPayloadExecute(napi_env, void* data) {
  auto* job = static_cast<CleanupPayloadWork*>(data);
  job->error = CleanPayload(*job);
}

napi_value SchedulePayload(napi_env env, napi_callback_info info, PayloadOperation operation) {
  size_t argc = 8;
  napi_value args[8];
  auto* job = new (std::nothrow) CleanupPayloadWork{};
  if (!job) return ThrowSystemError(env, "ENOMEM", "could not allocate payload work");
  job->operation = operation;
  const bool remove_entry = operation == PayloadOperation::Remove;
  const bool observe = operation == PayloadOperation::Observe;
  const size_t expected = operation == PayloadOperation::Bind ? 6 : (observe || remove_entry ? 8 : 7);
  bool valid = napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc == expected &&
      ReadString(env, args[0], &job->path) && !job->path.empty() && job->path.find('\0') == std::string::npos &&
      ReadCleanupId(env, args[1], &job->directory.dev) && ReadCleanupId(env, args[2], &job->directory.ino) &&
      ReadCleanupId(env, args[3], &job->owner.dev) && ReadCleanupId(env, args[4], &job->owner.ino);
  if (valid && operation == PayloadOperation::Bind) {
    valid = napi_get_value_bool(env, args[5], &job->create_journal) == napi_ok;
  } else if (valid) {
    valid = ReadString(env, args[remove_entry ? 6 : 5], &job->expected_journal) && IsPayloadKey(job->expected_journal);
    if (valid && observe) {
      valid = napi_get_value_bool(env, args[6], &job->create_inventory) == napi_ok &&
              napi_get_value_bool(env, args[7], &job->allow_payload) == napi_ok;
    } else if (valid) {
      valid = ReadString(env, args[expected - 1], &job->expected_inventory) && IsPayloadKey(job->expected_inventory);
    }
  }
  if (valid && remove_entry) {
    void* bytes;
    size_t length;
    bool buffer;
    valid = napi_is_buffer(env, args[5], &buffer) == napi_ok && buffer &&
        napi_get_buffer_info(env, args[5], &bytes, &length) == napi_ok && length > 0;
    if (valid) {
      job->name.assign(static_cast<const char*>(bytes), length);
      valid = job->name != "." && job->name != ".." && job->name != "owner.json" && job->name != ".receipt" &&
          job->name.find('/') == std::string::npos && job->name.find('\0') == std::string::npos;
    }
  }
  if (!valid) { delete job; return ThrowTypeError(env, "invalid cleanup directory, owner or payload entry"); }
  return ScheduleFilesystemWork(env, "clean repository payload", job, CleanupPayloadExecute);
}

napi_value BindCleanupJournal(napi_env env, napi_callback_info info) { return SchedulePayload(env, info, PayloadOperation::Bind); }
napi_value SealCleanupInventory(napi_env env, napi_callback_info info) { return SchedulePayload(env, info, PayloadOperation::Observe); }
napi_value RemoveCleanupPayload(napi_env env, napi_callback_info info) { return SchedulePayload(env, info, PayloadOperation::Remove); }
napi_value PrepareCleanupReceipt(napi_env env, napi_callback_info info) { return SchedulePayload(env, info, PayloadOperation::Prepare); }

struct CleanupReceiptWork : FilesystemWork {
  std::string parent, base, phase;
  CleanupIdentity original, receipt;
};

// Only ever move an exposed name without replacement. Inspect what the kernel
// actually moved, including when resuming a move made by a previous process.
int TakeCleanupDirectory(int parent, int work, const std::string& name, const CleanupIdentity& identity) {
  struct stat st;
  if (fstatat(work, name.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) {
    if (errno != ENOENT || RenameEntriesAt(parent, name, work, name, false) < 0) return errno;
    if (fstatat(work, name.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
  }
  if (identity.matches(st)) return 0;
  // Leave any newer arrival in place. Its predecessor remains recoverable in work.
  if (RenameEntriesAt(work, name, parent, name, false) < 0) return errno;
  if (fsync(work) < 0 || fsync(parent) < 0) return errno;
  return ESTALE;
}

// A prepared receipt can be inside the original, or already at a sibling
// name left by an older writer. Only the verified original descriptor may
// supply the nested receipt. A replacement at its path is never traversed.
int TakeReceipt(const CleanupReceiptWork& job, int parent, int work, const std::string& target,
                const std::string& spare) {
  struct stat st;
  if (fstatat(work, spare.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) return job.receipt.matches(st) ? 0 : ESTALE;
  if (errno != ENOENT) return errno;
  if (fstatat(parent, spare.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0)
    return TakeCleanupDirectory(parent, work, spare, job.receipt);
  if (errno != ENOENT) return errno;
  CleanupFd dir(openat(parent, target.c_str(), kCleanupDirectory));
  if (int error = CheckDirectoryIdentity(dir.fd, job.original)) return error;
  if (fstatat(dir.fd, ".receipt", &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
  if (!job.receipt.matches(st)) return ESTALE;
  if (RenameEntriesAt(dir.fd, ".receipt", work, spare, false) < 0) return errno;
  if (fstatat(work, spare.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
  if (!job.receipt.matches(st)) {
    if (RenameEntriesAt(work, spare, dir.fd, ".receipt", false) < 0) return errno;
    return ESTALE;
  }
  return fsync(dir.fd) < 0 ? errno : 0;
}

// Bind both directories to this ticket before moving its receipt. The identity
// record survives removal of either directory during confirmed retirement.

int AccessReceiptSource(int work, const std::string& name, const struct stat& marker,
                        ReceiptSourceOperation operation, CleanupFd& source) {
  const bool retire = operation == ReceiptSourceOperation::Retire;
  const std::string identity = name + ".identity";
  char target[256];
  const ssize_t size = readlinkat(work, identity.c_str(), target, sizeof(target));
  if (size < 0 && errno != ENOENT) return errno;
  if (size == sizeof(target)) return ESTALE;
  const bool recorded = size >= 0;
  std::string record = recorded ? std::string(target, size) : "";
  std::string slot = "0", shell = name;
  if (!recorded) {
    if (operation != ReceiptSourceOperation::Prepare) return retire ? 0 : ESTALE;
    if (int error = CreateCleanupDirectory(work, name, true, slot, shell)) return error;
  } else {
    // Older records always refer to slot zero. The optional slot is separate
    // from the three inode keys, and can only select this ticket's own names.
    const auto separator = record.find(':');
    if (separator != std::string::npos) {
      slot = record.substr(separator + 1);
      if (slot.empty() || slot.find_first_not_of("0123456789") != std::string::npos) return ESTALE;
      if (slot != "0") shell += "." + slot;
      record.resize(separator);
    }
  }
  CleanupFd seal(openat(work, shell.c_str(), kCleanupDirectory));
  if (seal.fd < 0) {
    if (errno != ENOENT || !retire) return errno;
    return recorded && unlinkat(work, identity.c_str(), 0) < 0 ? errno : 0;
  }
  struct stat enclosing, child;
  if (fstat(seal.fd, &enclosing) < 0) return errno;
  const std::string prefix = PayloadKey(marker) + "/" + PayloadKey(enclosing) + "/";
  if (operation == ReceiptSourceOperation::CheckSeal) {
    if (!recorded || record.compare(0, prefix.size(), prefix) != 0 || (enclosing.st_mode & 0777) != 0600) return ESTALE;
    return CheckCleanupSearchBarrier(seal.fd, "source");
  }
  if (recorded) {
    if (record.compare(0, prefix.size(), prefix) != 0) return ESTALE;
    if (fchmod(seal.fd, 0700) < 0) return errno;
  } else {
    if (mkdirat(seal.fd, "source", 0700) < 0) return errno;
  }
  source.fd = openat(seal.fd, "source", kCleanupDirectory);
  if (source.fd < 0) {
    if (!retire || errno != ENOENT) return errno;
  } else {
    if (fstat(source.fd, &child) < 0) return errno;
    const std::string observed = prefix + PayloadKey(child);
    if (recorded && record != observed) return ESTALE;
    if (!recorded) {
      if (int error = CheckCleanupContents(source.fd, false, false)) return error;
      if (fsync(seal.fd) < 0 || fsync(work) < 0) return errno;
      if (symlinkat((observed + ":" + slot).c_str(), work, identity.c_str()) < 0 || fsync(work) < 0) return errno;
    }
  }
  if (!retire) {
    // All other workers leave this search barrier in place while armed,
    // including when the shared gate reopens after a crash.
    if (fchmod(seal.fd, 0600) < 0 || fsync(seal.fd) < 0) return errno;
    return CheckCleanupSearchBarrier(seal.fd, "source");
  }
  if (source.fd >= 0) {
    if (fstatat(source.fd, "journal", &child, AT_SYMLINK_NOFOLLOW) == 0) return ESTALE;
    if (errno != ENOENT) return errno;
    if (unlinkat(source.fd, "journal.identity", 0) < 0 && errno != ENOENT) return errno;
    if (fsync(source.fd) < 0 || unlinkat(seal.fd, "source", AT_REMOVEDIR) < 0) return errno;
  }
  if (fsync(seal.fd) < 0 || unlinkat(work, shell.c_str(), AT_REMOVEDIR) < 0 || fsync(work) < 0) return errno;
  return unlinkat(work, identity.c_str(), 0) < 0 ? errno : 0;
}

// An atomic overwrite leaves a known inode at the deletion site. Replay can
// inspect it without reopening the seal which supplied the replacement.
int RetirePayloadJournal(int work, const std::string& vault, const std::string& seal,
                         const struct stat& marker, const CleanupReceiptWork& job) {
  const auto owner = PayloadKey(marker);
  const std::string target = vault + ".retiring", issued = vault + ".stamp", armed = vault + ".armed";
  std::string slot, journal, stamp;
  const int read_drained = ReadDirectoryIssuance(work, vault + ".drained", owner + "/", slot, journal);
  if (read_drained && read_drained != ENOENT) return read_drained;
  CleanupFd source(-1);
  struct stat st;
  if (read_drained == ENOENT) {
    // A displaced identity record cannot grant permission to open an armed source.
    if (fstatat(work, armed.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) return ESTALE;
    if (errno != ENOENT) return errno;
  } else {
    const int proof = ReadDirectoryIssuance(work, armed, owner + "/" + journal + "/", slot, stamp);
    if (!proof) {
      if (fstatat(work, target.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
      if (!S_ISDIR(st.st_mode)) return ESTALE;
      const auto found = PayloadKey(st);
      if (found == stamp) {
        if (int error = AccessReceiptSource(work, seal, marker, ReceiptSourceOperation::CheckSeal, source)) return error;
        return fsync(work) < 0 ? errno : 0;
      }
      // Revoke the authorization durably before reopening its source. Only
      // the original, drained journal permits another overwrite attempt.
      if (found != journal) return ESTALE;
      if (RenameEntriesAt(work, armed, work, issued, false) < 0 || fsync(work) < 0) return errno;
    } else if (proof != ENOENT) return proof;
  }
  if (int error = AccessReceiptSource(work, seal, marker, ReceiptSourceOperation::Open, source)) return error;
  if (read_drained == ENOENT) {
    if (int error = DrainJournalInCustody(work, vault, source.fd, owner, job.original, job.receipt, journal)) return error;
  }
  if (fstatat(work, target.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) {
    if (errno != ENOENT || fstatat(source.fd, "journal", &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
    if (!S_ISDIR(st.st_mode) || PayloadKey(st) != journal) return ESTALE;
    if (RenameEntriesAt(source.fd, "journal", work, target, false) < 0) return errno;
    if (fstatat(work, target.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
  }
  if (!S_ISDIR(st.st_mode) || PayloadKey(st) != journal) return ESTALE;
  // An earlier attempt may have renamed the drain record and failed its sync.
  // Persist both rename parents before unlinking any remaining deletion proof.
  if (fsync(source.fd) < 0 || fsync(work) < 0) return errno;
  // .drained identifies this journal and attests that all collected payload
  // was deleted. Only this state can resume after the final unlink of issued.
  CleanupFd drained(openat(work, target.c_str(), kCleanupDirectory));
  if (drained.fd < 0) return errno;
  const std::string prefix = owner + "/" + job.original.key() + "/";
  if (fstatat(drained.fd, "issued", &st, AT_SYMLINK_NOFOLLOW) == 0) {
    if (int error = VerifyReceiptIssuance(drained.fd, prefix, job.receipt)) return error;
    if (unlinkat(drained.fd, "issued", 0) < 0 || fsync(drained.fd) < 0) return errno;
  } else if (errno != ENOENT) return errno;
  if (int error = VisitCleanupEntries(drained.fd, [&](const dirent& entry) {
    const std::string name = entry.d_name;
    if (name != "observed" && !IsInventoryPage(name) && !(name[0] == 'x' && IsPayloadKey(name.substr(1)))) return ESTALE;
    struct stat record;
    if (fstatat(drained.fd, name.c_str(), &record, AT_SYMLINK_NOFOLLOW) < 0) return errno;
    if (!S_ISLNK(record.st_mode)) return ESTALE;
    return unlinkat(drained.fd, name.c_str(), 0) < 0 ? errno : 0;
  })) return error;
  if (fsync(drained.fd) < 0 || fsync(work) < 0) return errno;
  CleanupFd token(-1);
  if (int error = OpenIssuedDirectory(work, vault + ".mint-stamp", work, issued, owner + "/" + journal + "/",
                                      source.fd, "journal-receipt", true, token, stamp)) return error;
  if (int error = CheckCleanupContents(token.fd, false, false)) return error;
  if (fsync(source.fd) < 0 || fsync(work) < 0) return errno;
  if (RenameEntriesAt(work, issued, work, armed, false) < 0 || fsync(work) < 0) return errno;
  if (renameat(source.fd, "journal-receipt", work, target.c_str()) < 0) return errno;
  return fsync(work) < 0 || fsync(source.fd) < 0 ? errno : 0;
}

int RemoveJournalReceipt(int work, const std::string& vault, const std::string& owner) {
  const std::string target = vault + ".retiring", armed = vault + ".armed", drained = vault + ".drained";
  struct stat st;
  if (fstatat(work, target.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) {
    std::string slot, journal, receipt;
    if (int error = ReadDirectoryIssuance(work, drained, owner + "/", slot, journal)) return error;
    if (int error = ReadDirectoryIssuance(work, armed, owner + "/" + journal + "/", slot, receipt)) return error;
    if (!S_ISDIR(st.st_mode) || PayloadKey(st) != receipt) return ESTALE;
    if (unlinkat(work, target.c_str(), AT_REMOVEDIR) < 0) return errno;
  } else if (errno != ENOENT) return errno;
  if (fsync(work) < 0) return errno;
  for (const auto& record : {armed, drained}) {
    if (unlinkat(work, record.c_str(), 0) < 0 && errno != ENOENT) return errno;
  }
  return fsync(work) < 0 ? errno : 0;
}

int CommitCleanupReceipt(const CleanupReceiptWork& job, int parent, int work) {
  const std::string target = job.base + ".removing";
  const std::string spare = job.base + ".receipt";
  const std::string prefix = job.base + "." + std::to_string(job.receipt.dev) + "." + std::to_string(job.receipt.ino) + ".";
  const std::string seal = prefix + "seal", armed = prefix + "armed", ticket = prefix + job.phase;
  const std::string vault = target + ".payload";
  struct stat st;
  const bool present = fstatat(work, target.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0;
  if (!present && errno != ENOENT) return errno;
  const bool installed = present && job.receipt.matches(st);

  struct stat marker, intent;
  if (fstatat(parent, ticket.c_str(), &marker, AT_SYMLINK_NOFOLLOW) < 0) return errno;
  if (!S_ISREG(marker.st_mode)) return ESTALE;
  if (job.phase == "prepared" || job.phase == "deleted") {
    CleanupFd source(-1);
    CleanupFd journal(-1);
    if (int error = OpenPayloadJournal(work, vault, PayloadKey(marker), false, journal)) return error;
    if (int error = VerifyCapturedPayload(journal.fd, job.original.key())) return error;
    const bool authorized = fstatat(work, armed.c_str(), &intent, AT_SYMLINK_NOFOLLOW) == 0;
    if (!authorized && errno != ENOENT) return errno;
    if (authorized && (intent.st_dev != marker.st_dev || intent.st_ino != marker.st_ino)) return ESTALE;
    if (installed) {
      // Before arming, a relocated prepared receipt proves nothing. Once
      // armed, only our protected rename could move it out of its source.
      if (!authorized) return ESTALE;
      if (int error = AccessReceiptSource(work, seal, marker, ReceiptSourceOperation::CheckSeal, source)) return error;
    } else {
      if (authorized) {
        // Reopening the source invalidates its custody proof. Only disarm
        // when the original is still here, never after an ambiguous absence.
        if (int error = TakeCleanupDirectory(parent, work, target, job.original)) return error;
        if (unlinkat(work, armed.c_str(), 0) < 0 || fsync(work) < 0) return errno;
      }
      if (int error = AccessReceiptSource(work, seal, marker, ReceiptSourceOperation::Prepare, source)) return error;
      struct stat token;
      if (fstatat(source.fd, "receipt", &token, AT_SYMLINK_NOFOLLOW) < 0) {
        if (errno != ENOENT) return errno;
        if (int error = TakeReceipt(job, parent, work, target, spare)) return error;
        if (RenameEntriesAt(work, spare, source.fd, "receipt", false) < 0) return errno;
        if (fstatat(source.fd, "receipt", &token, AT_SYMLINK_NOFOLLOW) < 0) return errno;
      }
      if (!job.receipt.matches(token)) return ESTALE;
      if (int error = TakeCleanupDirectory(parent, work, target, job.original)) return error;
      if (fsync(source.fd) < 0 || fsync(parent) < 0 || fsync(work) < 0) return errno;
      if (linkat(parent, ticket.c_str(), work, armed.c_str(), 0) < 0 || fsync(work) < 0) return errno;
      if (renameat(source.fd, "receipt", work, target.c_str()) < 0 || fsync(source.fd) < 0) return errno;
    }
    if (fsync(work) < 0) return errno;
    if (RenameEntriesAt(parent, ticket, parent, prefix + "confirmed", false) < 0) return errno;
    return fsync(parent) < 0 ? errno : 0;
  }
  // Public replacements (including an arrival after deletion) remain intact.
  for (const auto& name : {target, spare}) {
    if (fstatat(parent, name.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) return EEXIST;
    if (errno != ENOENT) return errno;
  }
  if (fstatat(work, spare.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) return ESTALE;
  if (errno != ENOENT) return errno;
  if (present && !installed) return ESTALE;
  if (job.phase == "confirmed") {
    if (int error = RetirePayloadJournal(work, vault, seal, marker, job)) return error;
    if (RenameEntriesAt(parent, ticket, parent, prefix + "retired", false) < 0) return errno;
  }
  // Retry the durability barrier even when a previous rename is already visible.
  if (fsync(parent) < 0) return errno;
  // A replay of .retired already has positive deletion proof for the journal
  // and its payload. Only now may the source containing that proof be removed.
  for (const auto& name : {vault, vault + ".identity"}) {
    if (fstatat(work, name.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) return ESTALE;
    if (errno != ENOENT) return errno;
  }
  if (int error = RemoveJournalReceipt(work, vault, PayloadKey(marker))) return error;
  if (unlinkat(work, armed.c_str(), 0) < 0 && errno != ENOENT) return errno;
  if (fsync(work) < 0) return errno;
  CleanupFd source(-1);
  if (int error = AccessReceiptSource(work, seal, marker, ReceiptSourceOperation::Retire, source)) return error;
  if (installed && unlinkat(work, target.c_str(), AT_REMOVEDIR) < 0) return errno;
  return fsync(work) < 0 ? errno : 0;
}

int FinishCleanupInWorker(const CleanupReceiptWork& job) {
  CleanupFd parent(open(job.parent.c_str(), kCleanupDirectory));
  struct stat store;
  if (parent.fd < 0 || fstat(parent.fd, &store) < 0) return errno;
  const DeviceScope scope(store, job.original.dev);
  return WithCleanupEntries(parent.fd, [&](int work) {
    return CommitCleanupReceipt(job, parent.fd, work);
  });
}

void CleanupReceiptExecute(napi_env, void* data) {
  auto* job = static_cast<CleanupReceiptWork*>(data);
  job->error = FinishCleanupInWorker(*job);
}

napi_value FinishCleanupReceipt(napi_env env, napi_callback_info info) {
  size_t argc = 7;
  napi_value args[7];
  auto* job = new (std::nothrow) CleanupReceiptWork{};
  if (!job) return ThrowSystemError(env, "ENOMEM", "could not allocate cleanup work");
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 7 ||
      !ReadString(env, args[0], &job->parent) || job->parent.empty() || job->parent.find('\0') != std::string::npos ||
      !ReadEntry(env, args[1], &job->base) || !ReadCleanupId(env, args[2], &job->original.dev) || !ReadCleanupId(env, args[3], &job->original.ino) ||
      !ReadCleanupId(env, args[4], &job->receipt.dev) || !ReadCleanupId(env, args[5], &job->receipt.ino) ||
      !ReadString(env, args[6], &job->phase) ||
      (job->phase != "prepared" && job->phase != "deleted" && job->phase != "confirmed" && job->phase != "retired")) {
    delete job;
    return ThrowTypeError(env, "expected cleanup parent, ticket base, directory identities and confirmation phase");
  }
  return ScheduleFilesystemWork(env, "finish cleanup receipt", job, CleanupReceiptExecute);
}
