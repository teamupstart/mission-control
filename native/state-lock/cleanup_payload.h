// A symlink in the ticket's private directory records an observed child before
// traversal: i<device>.<inode> -> <parent device>.<parent inode>/<raw name>.
// d<device>.<inode> holds that same, emptied directory until the staging
// receipt is confirmed. Its presence distinguishes our withdrawal from a move
// by somebody else, including after a process exit.
std::string PayloadKey(const struct stat& st) {
  return std::to_string(RecordedDevice(st.st_dev)) + "." + std::to_string(st.st_ino);
}

bool IsPayloadKey(const std::string& key) {
  const auto dot = key.find('.');
  return dot != std::string::npos && dot != 0 && dot + 1 < key.size() &&
      key.find('.', dot + 1) == std::string::npos && key.find_first_not_of("0123456789.") == std::string::npos;
}

// An interrupted mkdir has no identity proof. Skip occupied slots, including
// a directory belonging to the previous process whose identity was never synced.
int CreateCleanupDirectory(int work, const std::string& base, bool bare_first, std::string& slot, std::string& name) {
  for (uint64_t i = 0; ; ++i) {
    slot = std::to_string(i);
    name = bare_first && i == 0 ? base : base + "." + slot;
    if (mkdirat(work, name.c_str(), 0700) == 0) return 0;
    if (errno != EEXIST) return errno;
  }
}

int ReadDirectoryIssuance(int fd, const std::string& name, const std::string& prefix,
                          std::string& slot, std::string& identity) {
  char bytes[256];
  const ssize_t size = readlinkat(fd, name.c_str(), bytes, sizeof(bytes));
  if (size < 0) return errno;
  const std::string record(bytes, size);
  const auto split = record.find('/', prefix.size());
  if (size == sizeof(bytes) || record.compare(0, prefix.size(), prefix) != 0 || split == std::string::npos) return ESTALE;
  slot = record.substr(prefix.size(), split - prefix.size());
  identity = record.substr(split + 1);
  if (slot.empty() || slot.find_first_not_of("0123456789") != std::string::npos) return ESTALE;
  return IsPayloadKey(identity) ? 0 : ESTALE;
}

// Create privately, record the inode durably, then publish without replacement.
// Once recorded, only that inode may be opened, including on restart.
int OpenIssuedDirectory(int work, const std::string& mint, int records, const std::string& record_name,
                        const std::string& prefix, int parent, const std::string& name, bool create,
                        CleanupFd& directory, std::string& identity) {
  std::string slot, source;
  const int error = ReadDirectoryIssuance(records, record_name, prefix, slot, identity);
  if (error) {
    if (error != ENOENT) return error;
    if (!create) return ESTALE;
    struct stat st;
    if (fstatat(parent, name.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) return ESTALE;
    if (errno != ENOENT) return errno;
    if (int creation = CreateCleanupDirectory(work, mint, false, slot, source)) return creation;
    if (fstatat(work, source.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0 || fsync(work) < 0) return errno;
    identity = PayloadKey(st);
    if (symlinkat((prefix + slot + "/" + identity).c_str(), records, record_name.c_str()) < 0) return errno;
  } else {
    source = mint + "." + slot;
  }
  struct stat st;
  if (fstatat(work, source.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) {
    if (!S_ISDIR(st.st_mode) || PayloadKey(st) != identity) return ESTALE;
    if (fsync(records) < 0 || RenameEntriesAt(work, source, parent, name, false) < 0) return errno;
  } else if (errno != ENOENT) return errno;
  directory.fd = openat(parent, name.c_str(), kCleanupDirectory);
  if (directory.fd < 0 || fstat(directory.fd, &st) < 0) return errno;
  if (PayloadKey(st) != identity) return ESTALE;
  return fsync(parent) < 0 || (parent != work && fsync(work) < 0) ? errno : 0;
}

int OpenPayloadJournal(int work, const std::string& vault, const std::string& owner, bool create, CleanupFd& journal) {
  std::string identity;
  return OpenIssuedDirectory(work, vault + ".new", work, vault + ".identity", owner + "/", work, vault, create, journal, identity);
}

template <class Visitor>
int VisitCleanupEntries(int fd, Visitor visit) {
  const int scan = openat(fd, ".", kCleanupDirectory);
  if (scan < 0) return errno;
  DIR* dir = fdopendir(scan);
  if (!dir) { const int error = errno; close(scan); return error; }
  int error = 0;
  while (!error) {
    errno = 0;
    const dirent* entry = readdir(dir);
    if (!entry) { error = errno; break; }
    if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) error = visit(*entry);
  }
  closedir(dir);
  return error;
}

bool IsInventoryPage(const std::string& name) {
  return name.compare(0, 8, "members.") == 0 && name.size() > 8 &&
      name.find_first_not_of("0123456789", 8) == std::string::npos;
}

// Each immutable page commits to its predecessor's inode and up to sixteen
// sorted directory identities, within the filesystem's symlink length limit.
// The observed record pins the last page. Missing pairs (or whole pages) can
// never turn a smaller surviving set into a complete inventory on restart.
int PayloadInventoryAnchor(int records, const std::set<std::string>& keys, bool create, std::string& anchor) {
  anchor = "empty";
  auto next = keys.begin();
  for (size_t page = 0; next != keys.end(); ++page) {
    const std::string name = "members." + std::to_string(page);
    std::string contents = anchor;
    for (size_t i = 0; i < 16 && next != keys.end(); ++i, ++next) {
      if (!IsPayloadKey(*next)) return ESTALE;
      contents += "/" + *next;
    }
    if (create && symlinkat(contents.c_str(), records, name.c_str()) < 0 && errno != EEXIST) return errno;
    char bytes[1024];
    const ssize_t size = readlinkat(records, name.c_str(), bytes, sizeof(bytes));
    if (size < 0) return errno;
    if (contents.size() != static_cast<size_t>(size) || contents.compare(0, contents.size(), bytes, size)) return ESTALE;
    struct stat st;
    if (fstatat(records, name.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
    anchor = PayloadKey(st);
  }
  return 0;
}

struct PayloadJournal {
  int fd;
  // POSIX names are byte strings. Keep them intact, including non-UTF-8 names.
  std::map<std::string, std::map<std::string, std::string>> children;
  std::string observed;

  int checkInventory(const std::string& root, bool create) {
    std::set<std::string> keys;
    for (const auto& parent : children)
      for (const auto& child : parent.second) keys.insert(child.second);
    std::string anchor;
    if (int error = PayloadInventoryAnchor(fd, keys, create, anchor)) return error;
    const std::string manifest = root + "/" + anchor;
    if (!create) return observed == manifest ? 0 : ESTALE;
    if (fsync(fd) < 0 || symlinkat(manifest.c_str(), fd, "observed") < 0 || fsync(fd) < 0) return errno;
    return 0;
  }

  int load() {
    return VisitCleanupEntries(fd, [&](const dirent& entry) {
      const std::string name = entry.d_name;
      if (name[0] == 'd' || name == "issued" || IsInventoryPage(name)) return 0;
      if (name != "observed" && name[0] != 'i') return ESTALE;
      char bytes[1024];  // two decimal integers and one filesystem component
      const ssize_t size = readlinkat(fd, name.c_str(), bytes, sizeof(bytes));
      if (size < 0) return errno;
      if (size == sizeof(bytes)) return ESTALE;
      const std::string location(bytes, size);
      if (name == "observed") { observed = location; return 0; }
      const auto slash = location.find('/');
      if (slash == std::string::npos) return ESTALE;
      auto& entries = children[location.substr(0, slash)];
      return entries.emplace(location.substr(slash + 1), name.substr(1)).second ? 0 : ESTALE;
    });
  }

  int remember(const std::string& parent, const std::string& name, const std::string& key) {
    auto [entry, added] = children[parent].emplace(name, key);
    if (!added) return entry->second == key ? 0 : ESTALE;
    if (symlinkat((parent + "/" + name).c_str(), fd, ("i" + key).c_str()) < 0) return errno;
    return fsync(fd) < 0 ? errno : 0;
  }

  // Bind the inode supplied by readdir before opening that name. Owned
  // payloads stay on the allocation's device; a mount cannot be withdrawn.
  int observe(int parent, const std::string& parent_key, dev_t device, const dirent& entry, bool& directory) {
    directory = entry.d_type == DT_DIR;
    if (entry.d_type == DT_UNKNOWN) {
      struct stat st;
      if (fstatat(parent, entry.d_name, &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
      if (st.st_ino != entry.d_ino) return ESTALE;
      directory = S_ISDIR(st.st_mode);
    }
    if (!directory) return children[parent_key].count(entry.d_name) ? ESTALE : 0;
    return remember(parent_key, entry.d_name, std::to_string(RecordedDevice(device)) + "." + std::to_string(entry.d_ino));
  }

  int returnOccupant(int parent, const std::string& name, const std::string& held, int reason) const {
    if (RenameEntriesAt(fd, held, parent, name, false) < 0) return errno == EEXIST ? ESTALE : errno;
    if (fsync(parent) < 0 || fsync(fd) < 0) return errno;
    return reason;
  }

  // Check both sides of each recorded move. A crash can leave an unexpected
  // occupant in custody before inspection. Return it only to a vacant name.
  int checkParent(int parent, const std::string& parent_key) const {
    const auto found = children.find(parent_key);
    if (found == children.end()) return 0;
    for (const auto& [name, key] : found->second) {
      const std::string held = "d" + key;
      struct stat st;
      if (fstatat(fd, held.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) {
        if (!S_ISDIR(st.st_mode) || PayloadKey(st) != key) return returnOccupant(parent, name, held, ESTALE);
        if (fstatat(parent, name.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) return ESTALE;
        if (errno != ENOENT) return errno;
        CleanupFd captured(openat(fd, held.c_str(), kCleanupDirectory));
        if (captured.fd < 0) return errno;
        if (int error = CheckCleanupContents(captured.fd, false, false)) {
          if (error == ENOTEMPTY) return returnOccupant(parent, name, held, error);
          return error;
        }
      } else {
        if (errno != ENOENT) return errno;
        if (fstatat(parent, name.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return errno == ENOENT ? ESTALE : errno;
        if (!S_ISDIR(st.st_mode) || PayloadKey(st) != key) return ESTALE;
      }
    }
    return 0;
  }

  int withdraw(int parent, const std::string& name, const std::string& key, int original) const {
    const std::string held = "d" + key;
    if (RenameEntriesAt(parent, name, fd, held, false) < 0) {
      if (errno != EACCES) return errno == ENOENT ? ESTALE : errno;
      // Moving a directory across parents can also require write access to the
      // directory itself on Linux. Repair only the descriptors already held.
      struct stat mode;
      if (fstat(parent, &mode) < 0 || fchmod(parent, mode.st_mode | S_IRWXU) < 0) return errno;
      if (fstat(original, &mode) < 0) return errno;
      if (!(mode.st_mode & S_IWUSR) && fchmod(original, mode.st_mode | S_IWUSR) < 0) return errno;
      if (RenameEntriesAt(parent, name, fd, held, false) < 0) return errno == ENOENT ? ESTALE : errno;
    }
    struct stat st;
    if (fstatat(fd, held.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
    if (!S_ISDIR(st.st_mode) || PayloadKey(st) != key) return returnOccupant(parent, name, held, ESTALE);
    if (int error = CheckCleanupContents(original, false, false)) return returnOccupant(parent, name, held, error);
    return fsync(parent) < 0 || fsync(fd) < 0 ? errno : 0;
  }

  int verifyCollected() const {
    for (const auto& parent : children) {
      for (const auto& entry : parent.second) {
        const auto& key = entry.second;
        CleanupFd held(openat(fd, ("d" + key).c_str(), kCleanupDirectory));
        if (held.fd < 0) return errno == ENOENT ? ESTALE : errno;
        struct stat st;
        if (fstat(held.fd, &st) < 0) return errno;
        if (PayloadKey(st) != key) return ESTALE;
        if (int error = CheckCleanupContents(held.fd, false, false)) return error;
      }
    }
    return 0;
  }
};

struct PayloadFrame {
  DIR* dir;
  int parent;
  std::string name, key;
};

// An empty name inventories the full tree. Removal only consumes identities
// already present in the durable journal, including on restart.
int WalkCleanupPayload(PayloadJournal& journal, int root, const struct stat& root_stat, const std::string& name) {
  const bool inventory = name.empty();
  std::vector<PayloadFrame> stack;
  auto enter = [&](int parent, const std::string& parent_key, const std::string& child_name) {
    const int child = openat(parent, child_name.empty() ? "." : child_name.c_str(), kCleanupDirectory);
    if (child < 0) {
      const int error = errno;
      if (inventory) return error == ENOENT || error == ENOTDIR || error == ELOOP ? ESTALE : error;
      if (error != ENOTDIR && error != ELOOP && error != ENOENT) return error;
      if (journal.children[parent_key].count(child_name)) return ESTALE;
      if (error == ENOENT) return 0;
      // unlink without AT_REMOVEDIR can never consume a directory replacement.
      return UnlinkForRemoval(parent, child_name, 0) < 0 && errno != ENOENT ? errno : 0;
    }
    DIR* dir = fdopendir(child);
    if (!dir) { const int error = errno; close(child); return error; }
    struct stat st;
    int error = fstat(child, &st) < 0 ? errno : 0;
    if (!error) {
      const auto key = PayloadKey(st);
      const auto& records = journal.children[parent_key];
      const auto expected = records.find(child_name);
      if (child_name.empty() ? key != parent_key : expected == records.end() || expected->second != key) error = ESTALE;
      if (!error) error = journal.checkParent(child, key);
      if (!error) {
        stack.push_back({dir, parent, child_name, key});
        return 0;
      }
    }
    closedir(dir);
    return error;
  };
  int error = enter(root, PayloadKey(root_stat), name);
  while (!stack.empty() && !error) {
    auto& frame = stack.back();
    errno = 0;
    const dirent* entry = readdir(frame.dir);
    if (entry) {
      if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) {
        if (frame.name.empty() && !strcmp(entry->d_name, ".receipt")) continue;
        bool descend = true;
        if (inventory) error = journal.observe(dirfd(frame.dir), frame.key, root_stat.st_dev, *entry, descend);
        if (!error && descend) error = enter(dirfd(frame.dir), frame.key, entry->d_name);
      }
    } else {
      error = errno;
      if (!error) error = inventory ? journal.checkParent(dirfd(frame.dir), frame.key)
                                    : journal.withdraw(frame.parent, frame.name, frame.key, dirfd(frame.dir));
      closedir(frame.dir);
      stack.pop_back();
    }
  }
  for (auto& frame : stack) closedir(frame.dir);
  return error;
}

int ProcessCleanupPayload(int records, int root, const std::string& name, bool listing, bool create_inventory) {
  PayloadJournal journal{records, {}, {}};
  if (int error = journal.load()) return error;
  struct stat st;
  if (fstat(root, &st) < 0) return errno;
  const auto key = PayloadKey(st);
  if (!create_inventory || !journal.observed.empty()) {
    if (int error = journal.checkInventory(key, false)) return error;
  } else if (listing) {
    // Carry a rollback's verified source into the inventory before observing
    // staging. A replacement arriving after the rename cannot become its child.
    char bytes[128];
    const ssize_t n = readlinkat(root, "rollback-source", bytes, sizeof(bytes));
    if (n >= 0) {
      const std::string record(bytes, n);
      const auto slash = record.find('/'), dot = record.rfind('.');
      if (n == sizeof(bytes) || slash != 64 || !IsPayloadKey(record.substr(slash + 1))) return ESTALE;
      // This record can predate the ticket by a reboot. Its source was on the same volume as staging.
      const auto source = std::to_string(RecordedDevice(st.st_dev)) + record.substr(dot);
      if (int error = journal.remember(key, "artifact", source)) return error;
    } else if (errno != ENOENT) return errno;
  }
  if (int error = journal.checkParent(root, key)) return error;
  if (listing) {
    if (!journal.observed.empty()) return 0;
    if (int error = WalkCleanupPayload(journal, root, st, "")) return error;
    return journal.checkInventory(key, true);
  }
  return name.empty() ? journal.verifyCollected() : WalkCleanupPayload(journal, root, st, name);
}

// Inspect the journal while the finalizer holds the gate for deletion. A
// prepared ticket may have spent an entire daemon restart outside that lock.
int VerifyCapturedPayload(int records, const std::string& root) {
  PayloadJournal journal{records, {}, {}};
  if (int error = journal.load()) return error;
  if (int error = journal.checkInventory(root, false)) return error;
  return journal.verifyCollected();
}

int InventoryReceiptPrefix(int records, const std::string& prefix, std::string& bound) {
  struct stat st;
  if (fstatat(records, "observed", &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
  if (!S_ISLNK(st.st_mode)) return ESTALE;
  bound = prefix + PayloadKey(st) + "/";
  return 0;
}

int VerifyReceiptIssuance(int records, const std::string& prefix, const CleanupIdentity& receipt) {
  std::string slot, issued, bound;
  if (int error = InventoryReceiptPrefix(records, prefix, bound)) return error;
  if (int error = ReadDirectoryIssuance(records, "issued", bound, slot, issued)) return error;
  return issued == receipt.key() ? 0 : ESTALE;
}

// An inventory entry requires its original directory until a protected rename
// installs an issued receipt over that inode. The armed record survives the
// rename. A restart can therefore distinguish deletion from an unexplained move.
int RetireCollectedDirectory(int work, int records, const struct stat& journal, const std::string& key) {
  const std::string held = "d" + key, inventory = "i" + key;
  const std::string issued = "p" + key, armed = "a" + key, deleted = "x" + key;
  const std::string prefix = PayloadKey(journal) + "/" + key + "/";
  const std::string seal = ".payload-" + PayloadKey(journal) + "-" + key;
  std::string slot, stamp;
  CleanupFd source(-1);
  struct stat st;
  int disposition = ReadDirectoryIssuance(records, deleted, prefix, slot, stamp);
  if (disposition != 0 && disposition != ENOENT) return disposition;
  if (disposition == ENOENT) {
    if (fstatat(records, inventory.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return errno;
    if (!S_ISLNK(st.st_mode)) return ESTALE;
    if (fstatat(records, held.c_str(), &st, AT_SYMLINK_NOFOLLOW) < 0) return errno == ENOENT ? ESTALE : errno;
    if (!S_ISDIR(st.st_mode)) return ESTALE;
    const std::string found = PayloadKey(st);
    const int authorization = ReadDirectoryIssuance(records, armed, prefix, slot, stamp);
    if (authorization != 0 && authorization != ENOENT) return authorization;
    if (!authorization && found == stamp) {
      if (int error = AccessReceiptSource(work, seal, journal, ReceiptSourceOperation::CheckSeal, source)) return error;
    } else {
      if (found != key) return ESTALE;
      // Revoke any prior authorization before reopening the receipt source.
      if (!authorization && (RenameEntriesAt(records, armed, records, issued, false) < 0 || fsync(records) < 0)) return errno;
      if (int error = AccessReceiptSource(work, seal, journal, ReceiptSourceOperation::Prepare, source)) return error;
      CleanupFd token(-1);
      if (int error = OpenIssuedDirectory(work, seal + ".mint", records, issued, prefix,
                                          source.fd, "receipt", true, token, stamp)) return error;
      if (int error = CheckCleanupContents(token.fd, false, false)) return error;
      if (RenameEntriesAt(records, issued, records, armed, false) < 0 || fsync(records) < 0) return errno;
      if (renameat(source.fd, "receipt", records, held.c_str()) < 0 || fsync(source.fd) < 0) return errno;
    }
    if (fsync(records) < 0 || RenameEntriesAt(records, armed, records, deleted, false) < 0) return errno;
  }
  // Persist positive deletion before retiring either the stamp or the inventory.
  if (fsync(records) < 0) return errno;
  if (fstatat(records, held.c_str(), &st, AT_SYMLINK_NOFOLLOW) == 0) {
    if (!S_ISDIR(st.st_mode) || PayloadKey(st) != stamp) return ESTALE;
    if (unlinkat(records, held.c_str(), AT_REMOVEDIR) < 0) return errno;
  } else if (errno != ENOENT) return errno;
  if (unlinkat(records, inventory.c_str(), 0) < 0 && errno != ENOENT) return errno;
  if (fsync(records) < 0) return errno;
  CleanupFd retired(-1);
  if (int error = AccessReceiptSource(work, seal, journal, ReceiptSourceOperation::Retire, retired)) return error;
  // Keep the disposition as this identity's proof until .drained is durable.
  return 0;
}

// Keep issued until the journal identity has been durably promoted to .drained.
int DrainCapturedPayload(int work, int records, const std::string& owner, const CleanupIdentity& original, const CleanupIdentity& receipt) {
  if (int error = VerifyReceiptIssuance(records, owner + "/" + original.key() + "/", receipt)) return error;
  struct stat journal;
  if (fstat(records, &journal) < 0) return errno;
  std::set<std::string> keys;
  const int error = VisitCleanupEntries(records, [&](const dirent& entry) {
    const std::string name = entry.d_name;
    if (name == "issued" || name == "observed" || IsInventoryPage(name)) return 0;
    if (!strchr("diapx", name[0]) || !IsPayloadKey(name.substr(1))) return ESTALE;
    keys.insert(name.substr(1));
    return 0;
  });
  if (error) return error;
  std::string anchor;
  if (int failure = PayloadInventoryAnchor(records, keys, false, anchor)) return failure;
  char manifest[128];
  const ssize_t size = readlinkat(records, "observed", manifest, sizeof(manifest));
  if (size < 0) return errno;
  if (std::string(manifest, size) != original.key() + "/" + anchor) return ESTALE;
  for (const auto& key : keys) {
    if (int failure = RetireCollectedDirectory(work, records, journal, key)) return failure;
  }
  return fsync(records) < 0 ? errno : 0;
}

// Keep the journal inode as a required input through draining. Moving the
// identity record into custody authorizes traversal, never inferred deletion.
int DrainJournalInCustody(int work, const std::string& vault, int source, const std::string& owner,
                         const CleanupIdentity& original, const CleanupIdentity& receipt, std::string& expected) {
  const std::string identity = vault + ".identity";
  struct stat st;
  std::string slot;
  const std::string prefix = owner + "/" + original.key() + "/";
  const int prior = ReadDirectoryIssuance(source, "journal.identity", owner + "/", slot, expected);
  if (prior && prior != ENOENT) return prior;
  const bool recorded = prior == 0;
  bool verified_children = false;
  if (!recorded) {
    if (fstatat(source, "journal", &st, AT_SYMLINK_NOFOLLOW) < 0) {
      if (errno != ENOENT) return errno;
      CleanupFd journal(-1);
      if (int error = OpenPayloadJournal(work, vault, owner, false, journal)) return error;
      if (int error = VerifyReceiptIssuance(journal.fd, prefix, receipt)) return error;
      if (int error = VerifyCapturedPayload(journal.fd, original.key())) return error;
      verified_children = true;
      if (RenameEntriesAt(work, vault, source, "journal", false) < 0) return errno;
    }
    if (fsync(source) < 0 || fsync(work) < 0) return errno;
    if (int error = ReadDirectoryIssuance(work, identity, owner + "/", slot, expected)) return error;
  }
  CleanupFd journal(openat(source, "journal", kCleanupDirectory));
  if (journal.fd < 0) return errno == ENOENT ? ESTALE : errno;
  if (fstat(journal.fd, &st) < 0) return errno;
  if (expected != PayloadKey(st)) return ESTALE;
  if (!recorded) {
    // Until custody is recorded, all of the observed children must still
    // exist. A missing held directory cannot be mistaken for partial disposal.
    if (!verified_children) {
      if (int error = VerifyReceiptIssuance(journal.fd, prefix, receipt)) return error;
      if (int error = VerifyCapturedPayload(journal.fd, original.key())) return error;
    }
    if (RenameEntriesAt(work, identity, source, "journal.identity", false) < 0) return errno;
  }
  if (fsync(source) < 0 || fsync(work) < 0) return errno;
  if (int error = DrainCapturedPayload(work, journal.fd, owner, original, receipt)) return error;
  if (RenameEntriesAt(source, "journal.identity", work, vault + ".drained", false) < 0) return errno;
  return fsync(work) < 0 || fsync(source) < 0 ? errno : 0;
}
