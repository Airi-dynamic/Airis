// Bounded Node-API metadata checks; every uncertain result uses the JS verifier.
#include <node_api.h>
#include <sys/stat.h>
#include <cstring>
#include <cstdint>
#include <cerrno>
#include <memory>
#include <string>
#if defined(__linux__)
#include <sys/inotify.h>
#include <unistd.h>
#include <cstdlib>
#include <algorithm>
#include <vector>
#include <unordered_map>
#include <set>
#endif
#define CHECK(call)                                                   \
  do {                                                                \
    if ((call) != napi_ok) {                                          \
      napi_throw_error(env, nullptr, "native stat argument failure"); \
      return nullptr;                                                 \
    }                                                                 \
  } while (0)
static bool number(const char*& p, const char* end, __int128 actual, char separator) {
  bool negative = p < end && *p == '-';
  if (negative) ++p;
  const char* first = p;
  __int128 value = 0;
  while (p < end && *p >= '0' && *p <= '9') {
    if (p - first >= 38) return false;
    value = value * 10 + (*p++ - '0');
  }
  if (p == first || (p - first > 1 && *first == '0') || (negative && value == 0)) return false;
  if (negative) value = -value;
  if (value != actual || p >= end || *p++ != separator) return false;
  return true;
}
static bool matches(const char* p, const char* end, const struct stat& value,
                    unsigned mode_mask = 0) {
#if defined(__APPLE__)
  const auto mtime = value.st_mtimespec, ctime = value.st_ctimespec;
#else
  const auto mtime = value.st_mtim, ctime = value.st_ctim;
#endif
  return number(p, end, value.st_dev, ':') && number(p, end, value.st_ino, ':') &&
         number(p, end, value.st_size, ':') &&
         number(p, end, static_cast<__int128>(mtime.tv_sec) * 1000000000 + mtime.tv_nsec, ':') &&
         number(p, end, static_cast<__int128>(ctime.tv_sec) * 1000000000 + ctime.tv_nsec,
                mode_mask ? ':' : '\0') &&
         (!mode_mask || number(p, end, value.st_mode & mode_mask, '\0')) && p == end;
}
static napi_value matching_kind(napi_env env, napi_callback_info info, bool directory,
                                bool permission = false) {
  size_t argc = 2;
  napi_value args[2];
  CHECK(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr));
  bool buffer = false;
  if (argc != 2) {
    napi_throw_type_error(env, nullptr, "expected buffer and count");
    return nullptr;
  }
  CHECK(napi_is_buffer(env, args[0], &buffer));
  if (!buffer) {
    napi_throw_type_error(env, nullptr, "expected buffer");
    return nullptr;
  }
  double requested;
  CHECK(napi_get_value_double(env, args[1], &requested));
  if (!(requested >= 0 && requested <= 8192) || requested != static_cast<uint32_t>(requested)) {
    napi_throw_range_error(env, nullptr, "invalid batch size");
    return nullptr;
  }
  const uint32_t count = static_cast<uint32_t>(requested);
  char* data;
  size_t size;
  CHECK(napi_get_buffer_info(env, args[0], reinterpret_cast<void**>(&data), &size));
  if (count > 8192 || size < count * 2 || size > 32 * 1024 * 1024) {
    napi_throw_range_error(env, nullptr, "invalid batch size");
    return nullptr;
  }
  napi_value result;
  uint8_t* flags;
  CHECK(napi_create_buffer(env, count, reinterpret_cast<void**>(&flags), &result));
  if (count == 0) {
    if (size != 0) {
      napi_throw_range_error(env, nullptr, "extra records");
      return nullptr;
    }
    return result;
  }
  const char* p = data;
  const char* end = data + size;
  for (uint32_t i = 0; i < count; ++i) {
    flags[i] = 0;
    const char* file = p;
    const char* finish = static_cast<const char*>(memchr(p, 0, end - p));
    if (!finish) {
      napi_throw_range_error(env, nullptr, "unterminated path");
      return nullptr;
    }
    p = finish + 1;
    const char* stamp = p;
    finish = static_cast<const char*>(memchr(p, 0, end - p));
    if (!finish) {
      napi_throw_range_error(env, nullptr, "unterminated stamp");
      return nullptr;
    }
    p = finish + 1;
    struct stat value;
    if (lstat(file, &value) == 0 && (directory ? S_ISDIR(value.st_mode) : S_ISREG(value.st_mode)))
      flags[i] = matches(stamp, p, value, permission ? 0777 : 0) ? 1 : 0;
  }
  if (p != end) {
    napi_throw_range_error(env, nullptr, "extra records");
    return nullptr;
  }
  return result;
}
static napi_value matching(napi_env env, napi_callback_info info) {
  return matching_kind(env, info, false);
}
static napi_value matching_files(napi_env env, napi_callback_info info) {
  return matching_kind(env, info, false, true);
}
static napi_value matching_directories(napi_env env, napi_callback_info info) {
  return matching_kind(env, info, true);
}
// Each checkpoint batch uses one libuv job. Its private copy can be read off
// the main thread even if the caller releases or changes the input buffer.
struct SealBatch {
  std::string records;
  napi_async_work work = nullptr;
  napi_deferred result;
  int32_t mismatch = -1;
};

static void check_seal(napi_env, void* raw) {
  auto& batch = *static_cast<SealBatch*>(raw);
  const char* p = batch.records.data();
  const char* end = p + batch.records.size();
  for (int32_t index = 0; p < end; ++index) {
    const char* file = p;
    const auto* sep = static_cast<const char*>(memchr(p, 0, end - p));
    const auto* last =
        sep ? static_cast<const char*>(memchr(sep + 1, 0, end - (sep + 1))) : nullptr;
    if (!last || file == sep) {
      batch.mismatch = index;
      return;
    }
    struct stat info;
    // Present inputs follow symlinks (stat); absent inputs reject even a
    // dangling symlink (lstat). Both match the portable seal exactly.
    const bool same = sep + 1 == last ? lstat(file, &info) == -1 && errno == ENOENT
                                      : stat(file, &info) == 0 && S_ISREG(info.st_mode) &&
                                            matches(sep + 1, last + 1, info, ~0u);
    if (!same) {
      batch.mismatch = index;
      return;
    }
    p = last + 1;
  }
}

static void finish_seal(napi_env env, napi_status status, void* raw) {
  std::unique_ptr<SealBatch> batch(static_cast<SealBatch*>(raw));
  napi_value result;
  if (status == napi_ok) {
    napi_create_int32(env, batch->mismatch, &result);
    napi_resolve_deferred(env, batch->result, result);
  } else {
    napi_value message;
    napi_create_string_utf8(env, "native input seal cancelled", NAPI_AUTO_LENGTH, &message);
    napi_create_error(env, nullptr, message, &result);
    napi_reject_deferred(env, batch->result, result);
  }
  napi_delete_async_work(env, batch->work);
}

static napi_value check_sealed_files(napi_env env, napi_callback_info info) {
  size_t argc = 1, size;
  napi_value input, label, promise;
  CHECK(napi_get_cb_info(env, info, &argc, &input, nullptr, nullptr));
  bool buffer = false;
  if (argc == 1) CHECK(napi_is_buffer(env, input, &buffer));
  if (!buffer) {
    napi_throw_type_error(env, nullptr, "expected seal buffer");
    return nullptr;
  }
  void* data;
  CHECK(napi_get_buffer_info(env, input, &data, &size));
  if (!size || size > 32 * 1024 * 1024) {
    napi_throw_range_error(env, nullptr, "invalid seal batch size");
    return nullptr;
  }
  auto batch = std::make_unique<SealBatch>();
  batch->records.assign(static_cast<const char*>(data), size);
  CHECK(napi_create_string_utf8(env, "checkSealedFiles", NAPI_AUTO_LENGTH, &label));
  CHECK(napi_create_promise(env, &batch->result, &promise));
  CHECK(napi_create_async_work(env, nullptr, label, check_seal, finish_seal, batch.get(),
                               &batch->work));
  if (napi_queue_async_work(env, batch->work) != napi_ok) {
    napi_delete_async_work(env, batch->work);
    napi_throw_error(env, nullptr, "failed to queue input seal");
    return nullptr;
  }
  batch.release();
  return promise;
}
#if defined(__linux__)
// One bounded, nonblocking kernel queue per output root. Overflow is sticky:
// only closing this observer and establishing a fresh complete baseline can
// authorize event-only reuse again. There is no libuv callback/fence involved.
struct ObservedPath {
  std::string path;
  bool file = false;
  dev_t device = 0;
  ino_t inode = 0;
  std::vector<std::string> aliases;
  bool retired = false;
};
struct Observer {
  int fd = -1;
  bool invalid = false;
  std::unordered_map<int, ObservedPath> paths;
  std::unordered_map<std::string, int> files;
  std::set<std::string> directories;
  void close() {
    if (fd != -1) {
      ::close(fd);
      fd = -1;
    }
    invalid = true;
  }
  ~Observer() { close(); }
};
static const napi_type_tag observer_tag = {0xdb061d23af81c471ULL, 0x87aa5eb26c8cb23dULL};
static void finalize_observer(napi_env, void* value, void*) {
  delete static_cast<Observer*>(value);
}
static Observer* observer_argument(napi_env env, napi_value value) {
  bool tagged = false;
  void* pointer = nullptr;
  if (napi_check_object_type_tag(env, value, &observer_tag, &tagged) != napi_ok || !tagged ||
      napi_unwrap(env, value, &pointer) != napi_ok || !pointer) {
    napi_throw_type_error(env, nullptr, "expected native directory observer");
    return nullptr;
  }
  return static_cast<Observer*>(pointer);
}
static bool directory_arguments(napi_env env, napi_value value, std::vector<std::string>& paths) {
  bool array = false;
  uint32_t length;
  if (napi_is_array(env, value, &array) != napi_ok || !array ||
      napi_get_array_length(env, value, &length) != napi_ok || length > 262144) {
    napi_throw_type_error(env, nullptr, "expected bounded directory array");
    return false;
  }
  for (uint32_t i = 0; i < length; ++i) {
    napi_value entry;
    size_t size;
    if (napi_get_element(env, value, i, &entry) != napi_ok ||
        napi_get_value_string_utf8(env, entry, nullptr, 0, &size) != napi_ok || size == 0 ||
        size > 1024 * 1024) {
      napi_throw_type_error(env, nullptr, "expected absolute directory path");
      return false;
    }
    std::vector<char> bytes(size + 1);
    if (napi_get_value_string_utf8(env, entry, bytes.data(), bytes.size(), &size) != napi_ok) {
      napi_throw_type_error(env, nullptr, "invalid directory path");
      return false;
    }
    std::string path(bytes.data(), size);
    if (path[0] != '/' || path.find('\0') != std::string::npos ||
        path.find("//") != std::string::npos || path.find("/./") != std::string::npos ||
        path.find("/../") != std::string::npos ||
        (path.size() > 1 && (path.back() == '/' || path.substr(path.size() - 2) == "/.")) ||
        (path.size() >= 3 && path.substr(path.size() - 3) == "/..")) {
      napi_throw_type_error(env, nullptr, "expected normalized absolute directory path");
      return false;
    }
    paths.push_back(std::move(path));
  }
  return true;
}
static bool add_directories(napi_env env, Observer* observer,
                            const std::vector<std::string>& paths) {
  if (observer->fd == -1 || observer->invalid) {
    napi_throw_error(env, nullptr, "directory observer is closed or invalid");
    return false;
  }
  constexpr uint32_t mask = IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO | IN_MODIFY |
                            IN_ATTRIB | IN_CLOSE_WRITE | IN_DELETE_SELF | IN_MOVE_SELF |
                            IN_UNMOUNT | IN_ONLYDIR | IN_DONT_FOLLOW;
  for (const auto& path : paths) {
    if (observer->directories.count(path)) continue;
    const int wd = inotify_add_watch(observer->fd, path.c_str(), mask);
    if (wd < 0 || observer->paths.count(wd)) {
      observer->invalid = true;
      napi_throw_error(env, nullptr,
                       wd < 0 ? std::strerror(errno) : "aliased directory observer path");
      return false;
    }
    observer->paths.emplace(wd, ObservedPath{path});
    observer->directories.insert(path);
  }
  return true;
}
static napi_value observe_directories(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1], result;
  CHECK(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr));
  if (argc != 1) {
    napi_throw_type_error(env, nullptr, "expected directory array");
    return nullptr;
  }
  std::vector<std::string> paths;
  if (!directory_arguments(env, args[0], paths)) return nullptr;
  auto observer = std::make_unique<Observer>();
  observer->fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
  if (observer->fd < 0) {
    napi_throw_error(env, nullptr, std::strerror(errno));
    return nullptr;
  }
  if (!add_directories(env, observer.get(), paths)) return nullptr;
  CHECK(napi_create_object(env, &result));
  CHECK(napi_type_tag_object(env, result, &observer_tag));
  CHECK(napi_wrap(env, result, observer.get(), finalize_observer, nullptr, nullptr));
  observer.release();
  return result;
}
static napi_value observe_add(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2], result;
  CHECK(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr));
  if (argc != 2) {
    napi_throw_type_error(env, nullptr, "expected observer and directory array");
    return nullptr;
  }
  Observer* observer = observer_argument(env, args[0]);
  if (!observer) return nullptr;
  std::vector<std::string> paths;
  if (!directory_arguments(env, args[1], paths) || !add_directories(env, observer, paths))
    return nullptr;
  CHECK(napi_get_undefined(env, &result));
  return result;
}
static napi_value observe_close(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1], result;
  CHECK(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr));
  if (argc != 1) {
    napi_throw_type_error(env, nullptr, "expected observer");
    return nullptr;
  }
  Observer* observer = observer_argument(env, args[0]);
  if (!observer) return nullptr;
  observer->close();
  CHECK(napi_get_undefined(env, &result));
  return result;
}
static napi_value observe_files(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2], result;
  CHECK(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr));
  if (argc != 2) {
    napi_throw_type_error(env, nullptr, "expected observer and owned file array");
    return nullptr;
  }
  Observer* observer = observer_argument(env, args[0]);
  if (!observer) return nullptr;
  if (observer->fd == -1 || observer->invalid) {
    napi_throw_error(env, nullptr, "observer is closed or invalid");
    return nullptr;
  }
  std::vector<std::string> paths;
  if (!directory_arguments(env, args[1], paths)) return nullptr;
  for (const auto& path : paths) {
    struct stat value;
    const bool exists = lstat(path.c_str(), &value) == 0;
    if ((!exists && errno != ENOENT && errno != ENOTDIR) || (exists && !S_ISREG(value.st_mode))) {
      observer->invalid = true;
      napi_throw_error(env, nullptr, "unverified owned output file");
      return nullptr;
    }
    const auto old = observer->files.find(path);
    if (old != observer->files.end()) {
      auto& record = observer->paths.at(old->second);
      if (exists && record.device == value.st_dev && record.inode == value.st_ino) continue;
      if (record.path != path) {
        const auto alias = std::find(record.aliases.begin(), record.aliases.end(), path);
        if (alias == record.aliases.end()) {
          observer->invalid = true;
          napi_throw_error(env, nullptr, "inconsistent inode alias");
          return nullptr;
        }
        record.aliases.erase(alias);
      } else if (!record.aliases.empty()) {
        record.path = std::move(record.aliases.back());
        record.aliases.pop_back();
      } else {
        // Keep the old descriptor until its queued IN_IGNORED is consumed.
        if (inotify_rm_watch(observer->fd, old->second) < 0 && errno != EINVAL) {
          observer->invalid = true;
          napi_throw_error(env, nullptr, std::strerror(errno));
          return nullptr;
        }
        record.retired = true;
      }
      observer->files.erase(old);
    }
    if (!exists) continue;
    const int wd = inotify_add_watch(observer->fd, path.c_str(),
                                     IN_MODIFY | IN_ATTRIB | IN_CLOSE_WRITE | IN_DELETE_SELF |
                                         IN_MOVE_SELF | IN_UNMOUNT | IN_DONT_FOLLOW);
    if (wd < 0) {
      observer->invalid = true;
      napi_throw_error(env, nullptr, std::strerror(errno));
      return nullptr;
    }
    struct stat after;
    if (lstat(path.c_str(), &after) != 0 || !S_ISREG(after.st_mode) ||
        after.st_dev != value.st_dev || after.st_ino != value.st_ino) {
      observer->invalid = true;
      napi_throw_error(env, nullptr, "owned inode changed while attaching observer");
      return nullptr;
    }
    const auto known = observer->paths.find(wd);
    if (known == observer->paths.end()) {
      observer->paths.emplace(wd, ObservedPath{path, true, value.st_dev, value.st_ino});
    } else {
      // inotify watches an inode, so npm hardlinks can return the same wd.
      auto& record = known->second;
      if (!record.file || record.retired || record.device != value.st_dev ||
          record.inode != value.st_ino) {
        observer->invalid = true;
        napi_throw_error(env, nullptr, "ambiguous owned inode observer");
        return nullptr;
      }
      record.aliases.push_back(path);
    }
    observer->files.emplace(path, wd);
  }
  CHECK(napi_get_undefined(env, &result));
  return result;
}
static napi_value observe_drain(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1], result, changed, invalid;
  CHECK(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr));
  if (argc != 1) {
    napi_throw_type_error(env, nullptr, "expected observer");
    return nullptr;
  }
  Observer* observer = observer_argument(env, args[0]);
  if (!observer) return nullptr;
  std::set<std::string> paths;
  const auto record_change = [&](std::string path) {
    if (paths.size() >= 262144)
      observer->invalid = true;
    else
      paths.insert(std::move(path));
  };
  size_t bytes = 0;
  alignas(inotify_event) char buffer[65536];
  while (observer->fd != -1) {
    const ssize_t size = read(observer->fd, buffer, sizeof(buffer));
    if (size < 0) {
      if (errno == EINTR) continue;
      if (errno != EAGAIN && errno != EWOULDBLOCK) observer->invalid = true;
      break;
    }
    if (size == 0) {
      observer->invalid = true;
      break;
    }
    bytes += static_cast<size_t>(size);
    size_t offset = 0;
    while (offset < static_cast<size_t>(size)) {
      if (offset % alignof(inotify_event) || size - offset < sizeof(inotify_event)) {
        observer->invalid = true;
        break;
      }
      const auto* event = reinterpret_cast<const inotify_event*>(buffer + offset);
      if (event->len > size - offset - sizeof(inotify_event)) {
        observer->invalid = true;
        break;
      }
      offset += sizeof(inotify_event) + event->len;
      if (event->mask & (IN_Q_OVERFLOW | IN_UNMOUNT)) observer->invalid = true;
      const auto found = observer->paths.find(event->wd);
      if (found == observer->paths.end()) {
        observer->invalid = true;
        continue;
      }
      const bool file = found->second.file;
      std::string path = found->second.path;
      if (!file && event->mask & (IN_IGNORED | IN_DELETE_SELF | IN_MOVE_SELF))
        observer->invalid = true;
      if (file) {
        if (event->len) {
          observer->invalid = true;
          continue;
        }
        for (const auto& alias : found->second.aliases) record_change(alias);
        if (event->mask & IN_IGNORED) {
          const auto forget = [&](const std::string& name) {
            const auto active = observer->files.find(name);
            if (active != observer->files.end() && active->second == event->wd)
              observer->files.erase(active);
          };
          forget(path);
          for (const auto& alias : found->second.aliases) forget(alias);
          observer->paths.erase(found);
        }
      }
      if (event->len) {
        const auto* end = static_cast<const char*>(memchr(event->name, 0, event->len));
        if (file || !end || end == event->name || memchr(event->name, '/', end - event->name)) {
          observer->invalid = true;
          continue;
        }
        if (path != "/") path += '/';
        path.append(event->name, end);
      }
      record_change(std::move(path));
    }
    // Continuous outside writers cannot make one foreground drain unbounded.
    // Once completeness is lost, consuming further buffers has no proof value.
    if (bytes >= 8 * 1024 * 1024) observer->invalid = true;
    if (observer->invalid) break;
  }
  CHECK(napi_create_object(env, &result));
  CHECK(napi_create_array_with_length(env, paths.size(), &changed));
  uint32_t index = 0;
  for (const auto& path : paths) {
    napi_value value;
    CHECK(napi_create_string_utf8(env, path.data(), path.size(), &value));
    CHECK(napi_set_element(env, changed, index++, value));
  }
  CHECK(napi_get_boolean(env, observer->invalid, &invalid));
  CHECK(napi_set_named_property(env, result, "changed", changed));
  CHECK(napi_set_named_property(env, result, "invalid", invalid));
  return result;
}
#endif
static napi_value init(napi_env env, napi_value exports) {
  napi_value method;
  CHECK(napi_create_function(env, "checkSealedFiles", NAPI_AUTO_LENGTH, check_sealed_files, nullptr,
                             &method));
  CHECK(napi_set_named_property(env, exports, "checkSealedFiles", method));
  CHECK(napi_create_function(env, "matching", NAPI_AUTO_LENGTH, matching, nullptr, &method));
  CHECK(napi_set_named_property(env, exports, "matching", method));
  CHECK(napi_create_function(env, "matchingDirectories", NAPI_AUTO_LENGTH, matching_directories,
                             nullptr, &method));
  CHECK(napi_set_named_property(env, exports, "matchingDirectories", method));
  CHECK(napi_create_function(env, "matchingFiles", NAPI_AUTO_LENGTH, matching_files, nullptr,
                             &method));
  CHECK(napi_set_named_property(env, exports, "matchingFiles", method));
#if defined(__linux__)
  const napi_property_descriptor observers[] = {
      {"observeDirectories", nullptr, observe_directories, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"observeAdd", nullptr, observe_add, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"observeFiles", nullptr, observe_files, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"observeDrain", nullptr, observe_drain, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"observeClose", nullptr, observe_close, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  CHECK(napi_define_properties(env, exports, 5, observers));
#endif
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
