// The daemon owns the lifetime. A capture worker arms the kernel queue while
// enumerating the checkout. Polling it at admission needs no second path walk.
const napi_type_tag kCheckoutWatchTag = {0x84b91f7862ab401dULL, 0x80409eb57d707cafULL};

struct CheckoutWatch {
  explicit CheckoutWatch(int fd) : queue(fd) {}
  ~CheckoutWatch() {
    for (const auto& entry : vnodes) close(entry.first);
    close(queue);
  }
  int queue;
  bool dirty = false;
  uint32_t directory_revision = 0;
  std::mutex vnode_mutex;
  std::map<int, struct stat> vnodes;
};

struct CheckoutWatchOwner { uint64_t id; };
std::mutex checkout_watch_mutex;
uint64_t next_checkout_watch = 0;
std::map<uint64_t, std::shared_ptr<CheckoutWatch>> checkout_watches;

void DropCheckoutWatch(napi_env, void* data, void*) {
  std::unique_ptr<CheckoutWatchOwner> owner(static_cast<CheckoutWatchOwner*>(data));
  std::shared_ptr<CheckoutWatch> released;
  {
    std::lock_guard<std::mutex> lock(checkout_watch_mutex);
    const auto it = checkout_watches.find(owner->id);
    if (it != checkout_watches.end()) {
      released = std::move(it->second);
      checkout_watches.erase(it);
    }
  }
}

std::shared_ptr<CheckoutWatch> FindCheckoutWatch(napi_env env, napi_value key) {
  uint64_t id;
  bool exact;
  if (napi_get_value_bigint_uint64(env, key, &id, &exact) != napi_ok || !exact) return {};
  std::lock_guard<std::mutex> lock(checkout_watch_mutex);
  auto it = checkout_watches.find(id);
  return it == checkout_watches.end() ? nullptr : it->second;
}

napi_value OpenCheckoutWatch(napi_env env, napi_callback_info) {
#if defined(__APPLE__)
  int fd = kqueue();
  if (fd >= 0 && fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); fd = -1; }
#else
  int fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
#endif
  if (fd < 0) return ThrowSystemError(env, "EWATCH", "Cannot open checkout change monitor");
  auto watch = std::make_shared<CheckoutWatch>(fd);
  auto owner = std::make_unique<CheckoutWatchOwner>();
  {
    std::lock_guard<std::mutex> lock(checkout_watch_mutex);
    owner->id = ++next_checkout_watch;
    checkout_watches.emplace(owner->id, watch);
  }
  napi_value result, id;
  if (napi_create_object(env, &result) != napi_ok ||
      napi_type_tag_object(env, result, &kCheckoutWatchTag) != napi_ok ||
      napi_create_bigint_uint64(env, owner->id, &id) != napi_ok ||
      napi_set_named_property(env, result, "id", id) != napi_ok ||
      napi_wrap(env, result, owner.get(), DropCheckoutWatch, nullptr, nullptr) != napi_ok) {
    DropCheckoutWatch(env, owner.release(), nullptr);
    return nullptr;
  }
  owner.release();
  return result;
}

napi_value CloseCheckoutWatch(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg;
  void* owner = nullptr;
  bool tagged = false;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
      napi_check_object_type_tag(env, arg, &kCheckoutWatchTag, &tagged) != napi_ok || !tagged ||
      napi_remove_wrap(env, arg, &owner) != napi_ok || !owner)
    return ThrowTypeError(env, "Expected checkout watch owner");
  DropCheckoutWatch(env, owner, nullptr);
  return Undefined(env);
}

napi_value WatchCheckoutPath(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  std::string path;
  bool directory;
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 3 ||
      !ReadString(env, args[1], &path) || path.find('\0') != std::string::npos ||
      napi_get_value_bool(env, args[2], &directory) != napi_ok)
    return ThrowTypeError(env, "Expected checkout watch, path and directory flag");
  auto watch = FindCheckoutWatch(env, args[0]);
  if (!watch) return ThrowTypeError(env, "Checkout watch closed");
#if defined(__APPLE__)
  int fd = open(path.c_str(), O_EVTONLY | O_SYMLINK | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return ThrowSystemError(env, "EWATCH", "Cannot open checkout input for observation");
  struct stat baseline{};
  struct kevent event;
  EV_SET(&event, fd, EVFILT_VNODE, EV_ADD | EV_CLEAR,
         NOTE_DELETE | NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_LINK | NOTE_RENAME | NOTE_REVOKE, 0, nullptr);
  if (fstat(fd, &baseline) < 0 || kevent(watch->queue, &event, 1, nullptr, 0, nullptr) < 0) {
    close(fd);
    return ThrowSystemError(env, "EWATCH", "Cannot arm checkout input");
  }
  std::lock_guard<std::mutex> lock(watch->vnode_mutex);
  watch->vnodes.emplace(fd, baseline);
#else
  const uint32_t mask = IN_DONT_FOLLOW | IN_DELETE_SELF | IN_MOVE_SELF | IN_ATTRIB |
      (directory ? IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO : IN_MODIFY);
  if (inotify_add_watch(watch->queue, path.c_str(), mask) < 0)
    return ThrowSystemError(env, "EWATCH", "Cannot arm checkout input");
#endif
  return Undefined(env);
}

napi_value CheckoutWatchRevision(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg;
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1)
    return ThrowTypeError(env, "Expected checkout watch");
  auto watch = FindCheckoutWatch(env, arg);
  if (!watch) return ThrowTypeError(env, "Checkout watch closed");
  // Latch material events. Darwin can emit NOTE_ATTRIB when Git merely
  // reads the index and advances atime, which is outside the checkout revision.
  std::lock_guard<std::mutex> lock(watch->vnode_mutex);
  // Bound synchronous polling even if a writer continually refills the queue.
  unsigned polls = 0;
  while (!watch->dirty) {
    if (++polls > 256) { watch->dirty = true; break; }
#if defined(__APPLE__)
    struct kevent event;
    struct timespec now{};
    int ready = kevent(watch->queue, nullptr, 0, &event, 1, &now);
    if (ready < 0 && errno == EINTR) continue;
    if (ready == 0) break;
    if (ready < 0 || (event.flags & (EV_EOF | EV_ERROR)) || (event.fflags & (NOTE_DELETE | NOTE_RENAME | NOTE_REVOKE))) {
      watch->dirty = true;
      break;
    }
    const int fd = static_cast<int>(event.ident);
    auto it = watch->vnodes.find(fd);
    struct stat current{};
    if (it == watch->vnodes.end() || fstat(fd, &current) < 0) { watch->dirty = true; break; }
    const auto& prior = it->second;
    if (S_ISDIR(prior.st_mode) && current.st_mode == prior.st_mode) {
      if (event.fflags != NOTE_ATTRIB || current.st_mtimespec.tv_sec != prior.st_mtimespec.tv_sec ||
          current.st_mtimespec.tv_nsec != prior.st_mtimespec.tv_nsec) ++watch->directory_revision;
      it->second = current;
      continue;
    }
    watch->dirty = event.fflags != NOTE_ATTRIB || current.st_mode != prior.st_mode || current.st_size != prior.st_size ||
        current.st_mtimespec.tv_sec != prior.st_mtimespec.tv_sec || current.st_mtimespec.tv_nsec != prior.st_mtimespec.tv_nsec ||
        current.st_ctimespec.tv_sec != prior.st_ctimespec.tv_sec || current.st_ctimespec.tv_nsec != prior.st_ctimespec.tv_nsec;
#else
    alignas(struct inotify_event) char events[4096];
    const ssize_t n = read(watch->queue, events, sizeof(events));
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && errno == EAGAIN) break;
    if (n <= 0) { watch->dirty = true; break; }
    for (ssize_t pos = 0; pos < n;) {
      const auto* event = reinterpret_cast<const struct inotify_event*>(events + pos);
      // A directory's named child-attribute event isn't a membership change.
      // Each material child has its own inode watch.
      if (event->len && (event->mask & (IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO))) {
        ++watch->directory_revision;
      } else if (!(event->len && (event->mask & ~IN_ISDIR) == IN_ATTRIB)) {
        watch->dirty = true;
      }
      pos += sizeof(*event) + event->len;
    }
#endif
  }
  napi_value result;
  napi_create_int64(env, watch->dirty ? -1LL : static_cast<int64_t>(watch->directory_revision), &result);
  return result;
}
