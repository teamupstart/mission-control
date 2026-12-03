// These syscall substitutions are linked only into the test worker. They let
// the fixture stop at a particular filesystem operation on Linux and macOS.
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int FixtureUnlinkAt(int fd, const char* name, int flags) {
  const int result = unlinkat(fd, name, flags);
  if (result != 0 || flags != 0 || strcmp(name, "swap-while-open") != 0) return result;
  const int parent = openat(fd, "..", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (parent < 0) return -1;
  int swapped = renameat(parent, "child", parent, "held-original");
  if (swapped == 0) swapped = mkdirat(parent, "child", 0700);
  const int error = errno;
  close(parent);
  errno = error;
  return swapped;
}

static int FixtureFsync(int fd) {
  struct stat st;
  if (fstatat(fd, ".fail-retirement-sync", &st, 0) == 0 && S_ISDIR(st.st_mode)) {
    errno = EIO;
    return -1;
  }
  return fsync(fd);
}

#define unlinkat FixtureUnlinkAt
#define fsync FixtureFsync
#include "production_state_lock.cc"
