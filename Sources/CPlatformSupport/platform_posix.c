#if defined(__APPLE__) || defined(__linux__)

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "CPlatformSupport.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <mach-o/dyld.h>
#endif

#if defined(__linux__)
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#if defined(SYS_statx) && defined(__has_include)
#if __has_include(<linux/stat.h>)
#include <linux/stat.h>
#define AICL_HAVE_LINUX_STATX 1
#endif
#endif
#endif

static int32_t posix_mode_to_kind(mode_t mode) {
    switch (mode & S_IFMT) {
        case S_IFREG:  return AICL_FILE_KIND_REGULAR;
        case S_IFDIR:  return AICL_FILE_KIND_DIRECTORY;
        case S_IFLNK:  return AICL_FILE_KIND_SYMLINK;
        case S_IFIFO:  return AICL_FILE_KIND_FIFO;
        case S_IFSOCK: return AICL_FILE_KIND_SOCKET;
        case S_IFCHR:
        case S_IFBLK:  return AICL_FILE_KIND_DEVICE;
        default:       return AICL_FILE_KIND_OTHER;
    }
}

static int32_t copy_str(const char *src, char *dst, size_t cap) {
    if (!src || !dst || cap == 0) return -1;
    size_t len = strlen(src);
    if (len >= cap) return -1;
    memcpy(dst, src, len + 1);
    return (int32_t)len;
}

int32_t aicl_file_identity(const char *utf8_path, aicl_file_identity_t *out) {
    if (!utf8_path || !out) return EINVAL;
    memset(out, 0, sizeof(*out));

#if defined(AICL_HAVE_LINUX_STATX)
    struct statx stx;
    memset(&stx, 0, sizeof(stx));
    long ret = syscall(
        SYS_statx,
        AT_FDCWD,
        utf8_path,
        AT_SYMLINK_NOFOLLOW,
        STATX_BASIC_STATS | STATX_NLINK | STATX_BTIME,
        &stx
    );
    if (ret == 0) {
        out->kind = posix_mode_to_kind((mode_t)stx.stx_mode);
        out->has_uid = true;
        out->uid = (uint32_t)stx.stx_uid;
        out->volume_id = (uint64_t)makedev(stx.stx_dev_major, stx.stx_dev_minor);
        out->file_id_low = (uint64_t)stx.stx_ino;
        out->file_id_high = 0;
        out->size = (int64_t)stx.stx_size;
        out->modified_sec = (int64_t)stx.stx_mtime.tv_sec;
        out->modified_nsec = (int32_t)stx.stx_mtime.tv_nsec;
        out->has_changed = true;
        out->changed_sec = (int64_t)stx.stx_ctime.tv_sec;
        out->changed_nsec = (int32_t)stx.stx_ctime.tv_nsec;
        if ((stx.stx_mask & STATX_BTIME) != 0) {
            out->has_created = true;
            out->created_sec = (int64_t)stx.stx_btime.tv_sec;
            out->created_nsec = (int32_t)stx.stx_btime.tv_nsec;
        }
        out->is_hidden_or_system = false;
        if ((stx.stx_mask & STATX_NLINK) != 0) {
            out->has_link_count = true;
            out->link_count = (uint32_t)stx.stx_nlink;
        }
        out->error_code = 0;
        return 0;
    }
    if (errno != ENOSYS && errno != EPERM && errno != EINVAL) {
        out->error_code = errno;
        return errno;
    }
#endif

    struct stat st;
    if (lstat(utf8_path, &st) != 0) {
        int err = errno;
        out->error_code = err;
        return err;
    }

    out->kind = posix_mode_to_kind(st.st_mode);
    out->has_uid = true;
    out->uid = (uint32_t)st.st_uid;
    out->volume_id = (uint64_t)st.st_dev;
    out->file_id_low = (uint64_t)st.st_ino;
    out->file_id_high = 0;
    out->size = (int64_t)st.st_size;
#if defined(__APPLE__)
    out->modified_sec = (int64_t)st.st_mtimespec.tv_sec;
    out->modified_nsec = (int32_t)st.st_mtimespec.tv_nsec;
    out->has_changed = true;
    out->changed_sec = (int64_t)st.st_ctimespec.tv_sec;
    out->changed_nsec = (int32_t)st.st_ctimespec.tv_nsec;
    out->has_created = true;
    out->created_sec = (int64_t)st.st_birthtimespec.tv_sec;
    out->created_nsec = (int32_t)st.st_birthtimespec.tv_nsec;
#else
    out->modified_sec = (int64_t)st.st_mtim.tv_sec;
    out->modified_nsec = (int32_t)st.st_mtim.tv_nsec;
    out->has_changed = true;
    out->changed_sec = (int64_t)st.st_ctim.tv_sec;
    out->changed_nsec = (int32_t)st.st_ctim.tv_nsec;
    out->has_created = false;
#endif
    out->is_hidden_or_system = false;
    out->has_link_count = true;
    out->link_count = (uint32_t)st.st_nlink;
    out->error_code = 0;
    return 0;
}

int32_t aicl_current_principal(uint32_t *out_uid, char *out_sid, size_t sid_cap) {
    (void)out_sid;
    (void)sid_cap;
    if (!out_uid) return 0;
    *out_uid = (uint32_t)getuid();
    return 1;
}

aicl_disk_capacity_t aicl_disk_capacity(const char *utf8_path) {
    aicl_disk_capacity_t result = {0, 0, false};
    if (!utf8_path) return result;

    struct statvfs vfs;
    if (statvfs(utf8_path, &vfs) != 0) {
        return result;
    }

    unsigned long long unit = vfs.f_frsize > 0 ? (unsigned long long)vfs.f_frsize : (unsigned long long)vfs.f_bsize;
    unsigned long long total = (unsigned long long)vfs.f_blocks * unit;
    unsigned long long avail = (unsigned long long)vfs.f_bavail * unit;
    if (total > (unsigned long long)INT64_MAX) total = (unsigned long long)INT64_MAX;
    if (avail > (unsigned long long)INT64_MAX) avail = (unsigned long long)INT64_MAX;

    result.total_bytes = (int64_t)total;
    result.available_bytes = (int64_t)avail;
    result.ok = true;
    return result;
}

bool aicl_has_active_file_lock(const char *utf8_path) {
    if (!utf8_path) return false;
    int fd = open(utf8_path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    if (fd < 0) return false;

    struct flock fl;
    memset(&fl, 0, sizeof(fl));
    fl.l_type = F_WRLCK;
    fl.l_whence = SEEK_SET;
    fl.l_start = 0;
    fl.l_len = 0;
    if (fcntl(fd, F_GETLK, &fl) == 0 && fl.l_type != F_UNLCK) {
        close(fd);
        return true;
    }

    // 使用 LOCK_EX | LOCK_NB 探测活跃 flock，使其他进程持有的 LOCK_SH 或 LOCK_EX 均能被检出
    if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
        int err = errno;
        close(fd);
        return err == EWOULDBLOCK || err == EAGAIN;
    }
    (void)flock(fd, LOCK_UN);
    close(fd);
    return false;
}

int32_t aicl_resolve_real_path(const char *utf8_path, char *out_buf, size_t out_cap) {
    if (!utf8_path || !out_buf || out_cap == 0) return -1;
    char *resolved = realpath(utf8_path, NULL);
    if (!resolved) return -1;
    int32_t len = copy_str(resolved, out_buf, out_cap);
    free(resolved);
    return len;
}

int32_t aicl_read_link(const char *utf8_path, char *out_buf, size_t out_cap) {
    if (!utf8_path || !out_buf || out_cap == 0) return -1;
    ssize_t n = readlink(utf8_path, out_buf, out_cap);
    if (n < 0 || (size_t)n >= out_cap) return -1;
    out_buf[n] = '\0';
    return (int32_t)n;
}

int32_t aicl_get_env(const char *utf8_name, char *out_buf, size_t out_cap) {
    if (!utf8_name || !out_buf || out_cap == 0) return -1;
    const char *val = getenv(utf8_name);
    if (!val) return -1;
    return copy_str(val, out_buf, out_cap);
}

int32_t aicl_get_known_path(int32_t kind, char *out_buf, size_t out_cap) {
    if (!out_buf || out_cap == 0) return -1;
    switch (kind) {
        case AICL_KNOWN_PATH_HOME: {
            const char *home = getenv("HOME");
            if (home && home[0] != '\0') {
                return copy_str(home, out_buf, out_cap);
            }
            struct passwd pwd;
            struct passwd *result = NULL;
            char pwbuf[4096];
            if (getpwuid_r(getuid(), &pwd, pwbuf, sizeof(pwbuf), &result) == 0 && result && result->pw_dir) {
                return copy_str(result->pw_dir, out_buf, out_cap);
            }
            return -1;
        }
        case AICL_KNOWN_PATH_USER_TEMP: {
#if defined(__APPLE__)
            char buf[PATH_MAX];
            size_t len = confstr(_CS_DARWIN_USER_TEMP_DIR, buf, sizeof(buf));
            if (len > 0 && len <= sizeof(buf) && buf[0] != '\0') {
                return copy_str(buf, out_buf, out_cap);
            }
#endif
            const char *tmpdir = getenv("TMPDIR");
            if (tmpdir && tmpdir[0] == '/') {
                return copy_str(tmpdir, out_buf, out_cap);
            }
            return copy_str("/tmp", out_buf, out_cap);
        }
        case AICL_KNOWN_PATH_EXECUTABLE: {
#if defined(__APPLE__)
            uint32_t size = (uint32_t)(out_cap > UINT32_MAX ? UINT32_MAX : out_cap);
            if (_NSGetExecutablePath(out_buf, &size) == 0) {
                return (int32_t)strlen(out_buf);
            }
            return -1;
#else
            ssize_t n = readlink("/proc/self/exe", out_buf, out_cap);
            if (n > 0 && (size_t)n < out_cap) {
                out_buf[n] = '\0';
                return (int32_t)n;
            }
            return -1;
#endif
        }
        default:
            return -1;
    }
}

struct aicl_ro_file {
    int fd;
};

aicl_ro_file_t *aicl_ro_file_open(const char *utf8_path) {
    if (!utf8_path) return NULL;
    int fd = open(utf8_path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return NULL;

    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
        close(fd);
        return NULL;
    }

    aicl_ro_file_t *handle = (aicl_ro_file_t *)malloc(sizeof(aicl_ro_file_t));
    if (!handle) {
        close(fd);
        return NULL;
    }
    handle->fd = fd;
    return handle;
}

int64_t aicl_ro_file_read(aicl_ro_file_t *file, uint8_t *buf, size_t count) {
    if (!file || !buf || count == 0) return 0;
    size_t total = 0;
    while (total < count) {
        ssize_t n = read(file->fd, buf + total, count - total);
        if (n < 0) {
            if (errno == EINTR) continue;
            return total > 0 ? (int64_t)total : -1;
        }
        if (n == 0) break;
        total += (size_t)n;
    }
    return (int64_t)total;
}

int64_t aicl_ro_file_size(aicl_ro_file_t *file) {
    if (!file) return -1;
    struct stat st;
    if (fstat(file->fd, &st) != 0) return -1;
    return (int64_t)st.st_size;
}

bool aicl_ro_file_seek(aicl_ro_file_t *file, uint64_t offset) {
    if (!file) return false;
    return lseek(file->fd, (off_t)offset, SEEK_SET) != (off_t)-1;
}

void aicl_ro_file_close(aicl_ro_file_t *file) {
    if (!file) return;
    close(file->fd);
    free(file);
}

bool aicl_list_directory(const char *utf8_path, aicl_dir_entry_cb cb, void *ctx) {
    if (!utf8_path || !cb) return false;
    int fd = open(utf8_path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return false;
    DIR *dir = fdopendir(fd);
    if (!dir) {
        close(fd);
        return false;
    }

    bool complete = false;
    while (true) {
        errno = 0;
        const struct dirent *entry = readdir(dir);
        if (!entry) {
            complete = errno == 0;
            break;
        }
        const char *name = entry->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
        if (!cb(name, ctx)) break;
    }
    closedir(dir);
    return complete;
}

void *aicl_data_directory_lock(const char *utf8_path) {
    if (!utf8_path) return NULL;
    int fd = open(utf8_path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0600);
    if (fd < 0) return NULL;
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_uid != geteuid()
        || flock(fd, LOCK_EX | LOCK_NB) != 0) {
        close(fd);
        return NULL;
    }
    int *handle = malloc(sizeof(*handle));
    if (!handle) {
        close(fd);
        return NULL;
    }
    *handle = fd;
    return handle;
}

void aicl_data_directory_unlock(void *handle) {
    if (!handle) return;
    close(*(int *)handle);
    free(handle);
}

bool aicl_posix_is_sticky_trash_dir(const char *utf8_path) {
    if (!utf8_path) return false;
    struct stat st;
    if (lstat(utf8_path, &st) != 0) return false;
    if (!S_ISDIR(st.st_mode)) return false;
    return (st.st_mode & S_ISVTX) != 0;
}

int32_t aicl_volume_case_sensitive(const char *utf8_path) {
    if (!utf8_path) return -1;
#if defined(__APPLE__) && defined(_PC_CASE_SENSITIVE)
    long val = pathconf(utf8_path, _PC_CASE_SENSITIVE);
    if (val == 1) return 1;
    if (val == 0) return 0;
    return -1;
#else
    return 1;
#endif
}

int32_t aicl_processor_count(void) {
    long count = sysconf(_SC_NPROCESSORS_ONLN);
    return count > 0 ? (int32_t)count : 1;
}

bool aicl_is_executable_file(const char *utf8_path) {
    if (!utf8_path || utf8_path[0] == '\0') return false;
    struct stat st;
    if (stat(utf8_path, &st) != 0 || !S_ISREG(st.st_mode)) return false;
    return access(utf8_path, X_OK) == 0;
}

static bool posix_write_all(int fd, const uint8_t *buf, size_t len) {
    if (len == 0) return true;
    if (!buf) return false;
    size_t offset = 0;
    while (offset < len) {
        ssize_t n = write(fd, buf + offset, len - offset);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (n == 0) return false;
        offset += (size_t)n;
    }
    return true;
}

bool aicl_write_stdout(const uint8_t *buf, size_t len) {
    return posix_write_all(STDOUT_FILENO, buf, len);
}

bool aicl_write_stderr(const uint8_t *buf, size_t len) {
    return posix_write_all(STDERR_FILENO, buf, len);
}

static int64_t posix_monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static bool posix_set_cloexec(int fd) {
    int flags = fcntl(fd, F_GETFD);
    if (flags < 0) return false;
    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC) == 0;
}

static bool posix_set_nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0) return false;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

static void posix_drain_pipe(
    int *fd_ptr,
    uint8_t **buf_ptr,
    size_t *len_ptr,
    size_t *cap_ptr,
    size_t limit
) {
    if (!fd_ptr || *fd_ptr < 0) return;
    uint8_t chunk[4096];
    while (true) {
        ssize_t n = read(*fd_ptr, chunk, sizeof(chunk));
        if (n > 0) {
            size_t got = (size_t)n;
            if (*len_ptr < limit) {
                size_t room = limit - *len_ptr;
                size_t take = got < room ? got : room;
                if (*len_ptr + take > *cap_ptr) {
                    size_t next_cap = *cap_ptr == 0 ? 4096 : *cap_ptr * 2;
                    while (next_cap < *len_ptr + take) {
                        if (next_cap > limit / 2) {
                            next_cap = limit;
                            break;
                        }
                        next_cap *= 2;
                    }
                    if (next_cap > limit) next_cap = limit;
                    uint8_t *grown = (uint8_t *)realloc(*buf_ptr, next_cap);
                    if (grown) {
                        *buf_ptr = grown;
                        *cap_ptr = next_cap;
                    } else {
                        take = 0;
                    }
                }
                if (take > 0) {
                    memcpy(*buf_ptr + *len_ptr, chunk, take);
                    *len_ptr += take;
                }
            }
            continue;
        }
        if (n == 0) {
            close(*fd_ptr);
            *fd_ptr = -1;
            return;
        }
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) return;
        close(*fd_ptr);
        *fd_ptr = -1;
        return;
    }
}

void aicl_run_process(
    const char *executable_utf8,
    const char *const *args_utf8,
    size_t argc,
    const char *const *env_utf8,
    size_t envc,
    int64_t timeout_ms,
    size_t output_limit,
    aicl_process_result_t *out_result
) {
    if (!out_result) return;
    memset(out_result, 0, sizeof(*out_result));
    out_result->exit_code = -1;

    if (!executable_utf8 || executable_utf8[0] == '\0') return;
    if (!aicl_is_executable_file(executable_utf8)) return;

    int stdout_pipe[2] = {-1, -1};
    int stderr_pipe[2] = {-1, -1};
    int devnull = -1;

    if (pipe(stdout_pipe) != 0) return;
    if (pipe(stderr_pipe) != 0) {
        close(stdout_pipe[0]);
        close(stdout_pipe[1]);
        return;
    }

    if (!posix_set_cloexec(stdout_pipe[0]) || !posix_set_cloexec(stdout_pipe[1])
        || !posix_set_cloexec(stderr_pipe[0]) || !posix_set_cloexec(stderr_pipe[1])
        || !posix_set_nonblock(stdout_pipe[0]) || !posix_set_nonblock(stderr_pipe[0])) {
        close(stdout_pipe[0]);
        close(stdout_pipe[1]);
        close(stderr_pipe[0]);
        close(stderr_pipe[1]);
        return;
    }

    devnull = open("/dev/null", O_RDONLY | O_CLOEXEC);
    if (devnull < 0) {
        close(stdout_pipe[0]);
        close(stdout_pipe[1]);
        close(stderr_pipe[0]);
        close(stderr_pipe[1]);
        return;
    }

    char **argv = (char **)calloc(argc + 2, sizeof(char *));
    char **envp = (char **)calloc(envc + 1, sizeof(char *));
    if (!argv || !envp) {
        free(argv);
        free(envp);
        close(devnull);
        close(stdout_pipe[0]);
        close(stdout_pipe[1]);
        close(stderr_pipe[0]);
        close(stderr_pipe[1]);
        return;
    }
    argv[0] = (char *)executable_utf8;
    for (size_t i = 0; i < argc; ++i) {
        argv[i + 1] = (char *)(args_utf8 && args_utf8[i] ? args_utf8[i] : "");
    }
    argv[argc + 1] = NULL;
    for (size_t i = 0; i < envc; ++i) {
        envp[i] = (char *)(env_utf8 && env_utf8[i] ? env_utf8[i] : "");
    }
    envp[envc] = NULL;

    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attr;
    bool actions_init = (posix_spawn_file_actions_init(&actions) == 0);
    bool attr_init = (posix_spawnattr_init(&attr) == 0);
    int spawn_rc = -1;
    pid_t pid = -1;

    if (actions_init && attr_init) {
        int fa_rc = 0;
        fa_rc |= posix_spawn_file_actions_adddup2(&actions, devnull, STDIN_FILENO);
        fa_rc |= posix_spawn_file_actions_adddup2(&actions, stdout_pipe[1], STDOUT_FILENO);
        fa_rc |= posix_spawn_file_actions_adddup2(&actions, stderr_pipe[1], STDERR_FILENO);
#if !(defined(__APPLE__) && defined(POSIX_SPAWN_CLOEXEC_DEFAULT))
        if (devnull > 2) fa_rc |= posix_spawn_file_actions_addclose(&actions, devnull);
        if (stdout_pipe[0] > 2) fa_rc |= posix_spawn_file_actions_addclose(&actions, stdout_pipe[0]);
        if (stdout_pipe[1] > 2) fa_rc |= posix_spawn_file_actions_addclose(&actions, stdout_pipe[1]);
        if (stderr_pipe[0] > 2) fa_rc |= posix_spawn_file_actions_addclose(&actions, stderr_pipe[0]);
        if (stderr_pipe[1] > 2) fa_rc |= posix_spawn_file_actions_addclose(&actions, stderr_pipe[1]);
#endif
        short flags = POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF;
#if defined(__APPLE__) && defined(POSIX_SPAWN_CLOEXEC_DEFAULT)
        flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#endif
        sigset_t sigdef;
        sigemptyset(&sigdef);
        sigaddset(&sigdef, SIGPIPE);
        int attr_rc = 0;
        attr_rc |= posix_spawnattr_setflags(&attr, flags);
        attr_rc |= posix_spawnattr_setpgroup(&attr, 0);
        attr_rc |= posix_spawnattr_setsigdefault(&attr, &sigdef);

        if (fa_rc == 0 && attr_rc == 0) {
            spawn_rc = posix_spawn(&pid, executable_utf8, &actions, &attr, argv, envp);
        }
    }

    if (actions_init) posix_spawn_file_actions_destroy(&actions);
    if (attr_init) posix_spawnattr_destroy(&attr);
    free(argv);
    free(envp);
    close(devnull);
    close(stdout_pipe[1]);
    close(stderr_pipe[1]);

    if (spawn_rc != 0 || pid <= 0) {
        close(stdout_pipe[0]);
        close(stderr_pipe[0]);
        return;
    }

    out_result->launched = true;

    int out_fd = stdout_pipe[0];
    int err_fd = stderr_pipe[0];
    uint8_t *out_buf = NULL;
    size_t out_len = 0;
    size_t out_cap = 0;
    uint8_t *err_buf = NULL;
    size_t err_len = 0;
    size_t err_cap = 0;

    int64_t start_ms = posix_monotonic_ms();
    int64_t clamped_timeout = timeout_ms > 0 ? timeout_ms : 0;
    int64_t deadline_ms = start_ms + clamped_timeout;
    int64_t kill_deadline_ms = 0;
    int64_t abandon_deadline_ms = 0;
    int64_t drain_deadline_ms = 0;

    bool child_exited = false;
    bool timed_out = false;
    bool sent_term = false;
    bool sent_kill = false;
    int32_t exit_code = -1;

    while (true) {
        if (!child_exited) {
            int status = 0;
            pid_t waited = waitpid(pid, &status, WNOHANG);
            if (waited == pid) {
                child_exited = true;
                if (WIFEXITED(status)) {
                    exit_code = (int32_t)WEXITSTATUS(status);
                } else if (WIFSIGNALED(status)) {
                    exit_code = 128 + (int32_t)WTERMSIG(status);
                } else {
                    exit_code = -1;
                }
                drain_deadline_ms = posix_monotonic_ms() + 50;
            } else if (waited < 0 && errno != EINTR) {
                child_exited = true;
                drain_deadline_ms = posix_monotonic_ms() + 50;
            }
        }

        int64_t now = posix_monotonic_ms();
        if (!child_exited) {
            if (!sent_term && now >= deadline_ms) {
                timed_out = true;
                sent_term = true;
                (void)kill(-pid, SIGTERM);
                (void)kill(pid, SIGTERM);
                kill_deadline_ms = now + 3000;
            } else if (sent_term && !sent_kill && now >= kill_deadline_ms) {
                sent_kill = true;
                (void)kill(-pid, SIGKILL);
                (void)kill(pid, SIGKILL);
                abandon_deadline_ms = now + 2000;
            } else if (sent_kill && now >= abandon_deadline_ms) {
                break;
            }
        }

        if (child_exited) {
            if (out_fd >= 0) posix_drain_pipe(&out_fd, &out_buf, &out_len, &out_cap, output_limit);
            if (err_fd >= 0) posix_drain_pipe(&err_fd, &err_buf, &err_len, &err_cap, output_limit);
            if (out_fd < 0 && err_fd < 0) break;
            if (now >= drain_deadline_ms) break;
        }

        struct pollfd pfds[2];
        nfds_t nfds = 0;
        int out_idx = -1;
        int err_idx = -1;
        if (out_fd >= 0) {
            out_idx = (int)nfds;
            pfds[nfds].fd = out_fd;
            pfds[nfds].events = POLLIN;
            pfds[nfds].revents = 0;
            nfds += 1;
        }
        if (err_fd >= 0) {
            err_idx = (int)nfds;
            pfds[nfds].fd = err_fd;
            pfds[nfds].events = POLLIN;
            pfds[nfds].revents = 0;
            nfds += 1;
        }

        int64_t next_target = child_exited
            ? drain_deadline_ms
            : (!sent_term ? deadline_ms : (!sent_kill ? kill_deadline_ms : abandon_deadline_ms));
        int64_t rem = next_target - now;
        if (rem < 0) rem = 0;
        int poll_ms = (int)(rem > 25 ? 25 : rem);
        if (!child_exited && poll_ms == 0 && nfds == 0) {
            poll_ms = 5;
        }

        if (nfds > 0) {
            int pr = poll(pfds, nfds, poll_ms);
            if (pr > 0) {
                if (out_idx >= 0 && pfds[out_idx].revents != 0) {
                    posix_drain_pipe(&out_fd, &out_buf, &out_len, &out_cap, output_limit);
                }
                if (err_idx >= 0 && pfds[err_idx].revents != 0) {
                    posix_drain_pipe(&err_fd, &err_buf, &err_len, &err_cap, output_limit);
                }
            }
        } else {
            struct timespec ts;
            ts.tv_sec = poll_ms / 1000;
            ts.tv_nsec = (long)(poll_ms % 1000) * 1000000L;
            (void)nanosleep(&ts, NULL);
        }
    }

    if (!child_exited) {
        int status = 0;
        if (waitpid(pid, &status, WNOHANG) == pid) {
            if (WIFEXITED(status)) {
                exit_code = (int32_t)WEXITSTATUS(status);
            } else if (WIFSIGNALED(status)) {
                exit_code = 128 + (int32_t)WTERMSIG(status);
            }
        }
    }

    if (out_fd >= 0) close(out_fd);
    if (err_fd >= 0) close(err_fd);

    out_result->timed_out = timed_out;
    out_result->exit_code = timed_out ? -1 : exit_code;
    out_result->stdout_buf = out_buf;
    out_result->stdout_len = out_len;
    out_result->stderr_buf = err_buf;
    out_result->stderr_len = err_len;
}

void aicl_process_result_free(aicl_process_result_t *result) {
    if (!result) return;
    free(result->stdout_buf);
    free(result->stderr_buf);
    result->stdout_buf = NULL;
    result->stdout_len = 0;
    result->stderr_buf = NULL;
    result->stderr_len = 0;
}

#endif
