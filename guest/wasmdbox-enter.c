#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define MAX_BINDS 32
#define CGROUP_ROOT "/sys/fs/cgroup"
#define CGROUP_BASE "/sys/fs/cgroup/wasmdbox"

#ifndef AF_VSOCK
#define AF_VSOCK 40
#endif

struct bind_spec {
  char src[PATH_MAX];
  char dst[PATH_MAX];
  bool read_only;
};

static volatile pid_t g_child_pid = 0;

static void forward_signal(int sig) {
  pid_t pid = g_child_pid;
  if (pid > 0) {
    (void)kill(pid, sig);
  }
}

static void die(const char *msg) {
  fprintf(stderr, "wasmdbox-enter: %s: %s\n", msg, strerror(errno));
  exit(126);
}

static void die_msg(const char *msg) {
  fprintf(stderr, "wasmdbox-enter: %s\n", msg);
  exit(126);
}

static bool valid_run_id(const char *id) {
  if (!id || !id[0]) return false;
  size_t len = 0;
  for (const char *p = id; *p; p++, len++) {
    if (len >= 64) return false;
    char c = *p;
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '-' || c == '_';
    if (!ok) return false;
  }
  return true;
}

static bool valid_abs_path(const char *p) {
  if (!p || p[0] != '/') return false;
  if (strstr(p, "/../") != NULL) return false;
  size_t len = strlen(p);
  if (len >= 3 && strcmp(p + len - 3, "/..") == 0) return false;
  if (strcmp(p, "/..") == 0) return false;
  return len < PATH_MAX - 64;
}

static int write_file_str(const char *path, const char *val) {
  int fd = open(path, O_WRONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  size_t len = strlen(val);
  ssize_t n = write(fd, val, len);
  int saved = errno;
  close(fd);
  errno = saved;
  return (n == (ssize_t)len) ? 0 : -1;
}

static int mkdir_p(const char *path, mode_t mode) {
  char buf[PATH_MAX];
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof(buf)) {
    errno = ENAMETOOLONG;
    return -1;
  }
  memcpy(buf, path, len + 1);
  for (char *p = buf + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      if (mkdir(buf, mode) < 0 && errno != EEXIST) return -1;
      *p = '/';
    }
  }
  if (mkdir(buf, mode) < 0 && errno != EEXIST) return -1;
  return 0;
}

static int cleanup_run(const char *run_id, int timeout_ms) {
  if (!valid_run_id(run_id)) die_msg("invalid run-id");
  char cg_dir[160];
  char path[256];
  snprintf(cg_dir, sizeof(cg_dir), "%s/%s", CGROUP_BASE, run_id);

  struct stat st;
  if (stat(cg_dir, &st) == 0) {
    snprintf(path, sizeof(path), "%s/cgroup.kill", cg_dir);
    (void)write_file_str(path, "1\n");

    struct timespec start, now;
    clock_gettime(CLOCK_MONOTONIC, &start);
    bool populated = true;
    for (;;) {
      snprintf(path, sizeof(path), "%s/cgroup.events", cg_dir);
      int fd = open(path, O_RDONLY | O_CLOEXEC);
      if (fd < 0) {
        if (errno == ENOENT) {
          populated = false;
          break;
        }
      } else {
        char buf[512];
        ssize_t n = read(fd, buf, sizeof(buf) - 1);
        close(fd);
        if (n > 0) {
          buf[n] = '\0';
          if (strstr(buf, "populated 0") != NULL) {
            populated = false;
            break;
          }
        }
      }
      clock_gettime(CLOCK_MONOTONIC, &now);
      long elapsed = (now.tv_sec - start.tv_sec) * 1000L +
                     (now.tv_nsec - start.tv_nsec) / 1000000L;
      if (elapsed >= timeout_ms) break;
      /* Re-signal cgroup.kill while polling in case of fork race. */
      snprintf(path, sizeof(path), "%s/cgroup.kill", cg_dir);
      (void)write_file_str(path, "1\n");
      struct timespec ts = {0, 20 * 1000 * 1000};
      nanosleep(&ts, NULL);
    }

    if (populated) {
      fprintf(stderr, "wasmdbox-enter: cgroup %s still populated after %dms\n",
              run_id, timeout_ms);
      return 2;
    }
    (void)rmdir(cg_dir);
  } else if (errno != ENOENT) {
    fprintf(stderr, "wasmdbox-enter: stat(%s) failed: %s\n", cg_dir,
            strerror(errno));
    return 2;
  }

  snprintf(path, sizeof(path), "/run/wasmdbox/roots/%s", run_id);
  (void)rmdir(path);
  return 0;
}

static void setup_cgroup(const char *run_id, const char *memory_max,
                         const char *pids_max) {
  struct stat st;
  if (stat(CGROUP_ROOT "/cgroup.controllers", &st) != 0) {
    (void)mkdir(CGROUP_ROOT, 0755);
    (void)mount("cgroup2", CGROUP_ROOT, "cgroup2", 0, NULL);
  }
  if (mkdir(CGROUP_BASE, 0755) < 0 && errno != EEXIST) {
    die("mkdir cgroup base");
  }
  /* Best-effort enable memory + pids controllers on root and base. */
  (void)write_file_str(CGROUP_ROOT "/cgroup.subtree_control", "+memory +pids\n");
  (void)write_file_str(CGROUP_BASE "/cgroup.subtree_control", "+memory +pids\n");

  char cg_dir[160];
  char path[256];
  snprintf(cg_dir, sizeof(cg_dir), "%s/%s", CGROUP_BASE, run_id);
  if (mkdir(cg_dir, 0755) < 0 && errno != EEXIST) {
    die("mkdir run cgroup");
  }
  /* Fail closed whenever caller explicitly requested memory or pids limits. */
  if (memory_max && memory_max[0]) {
    snprintf(path, sizeof(path), "%s/memory.max", cg_dir);
    if (write_file_str(path, memory_max) < 0) {
      die("write memory.max");
    }
    snprintf(path, sizeof(path), "%s/memory.oom.group", cg_dir);
    (void)write_file_str(path, "1\n");
  }
  if (pids_max && pids_max[0]) {
    snprintf(path, sizeof(path), "%s/pids.max", cg_dir);
    if (write_file_str(path, pids_max) < 0) {
      die("write pids.max");
    }
  }
  char pid_buf[32];
  snprintf(pid_buf, sizeof(pid_buf), "%d\n", (int)getpid());
  snprintf(path, sizeof(path), "%s/cgroup.procs", cg_dir);
  if (write_file_str(path, pid_buf) < 0) {
    die("join run cgroup");
  }
}

static void isolate_network_and_vsock(void) {
  /* Step 1: intermediate netns where child_ns_mode is switched to "local". */
  if (unshare(CLONE_NEWNET) < 0) die("unshare(CLONE_NEWNET) parent");
  if (write_file_str("/proc/sys/net/vsock/child_ns_mode", "local\n") < 0) {
    die("set vsock child_ns_mode=local");
  }
  /* Step 2: child netns inherits local vsock mode; kwvsock returns ENETUNREACH. */
  if (unshare(CLONE_NEWNET) < 0) die("unshare(CLONE_NEWNET) child");
}

static void install_vsock_seccomp_filter(void) {
  /* Block socket(AF_VSOCK, ...) and socketpair(AF_VSOCK, ...) on aarch64 so
   * unprivileged runs cannot connect directly to host 9p/kwtty vsock ports. */
  struct sock_filter filter[] = {
    /* Verify architecture is aarch64; allow otherwise (never happens in this image). */
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, arch))),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_AARCH64, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    /* Load syscall number */
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, nr))),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socket, 1, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socketpair, 0, 3),
    /* Check arg0 (domain) == AF_VSOCK (40) */
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (offsetof(struct seccomp_data, args[0]))),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_VSOCK, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EACCES & SECCOMP_RET_DATA)),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog prog = {
    .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
    .filter = filter,
  };
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) < 0) {
    die("PR_SET_SECCOMP vsock filter");
  }
}

static void bind_mount(const char *src, const char *dst, bool read_only) {
  if (mount(src, dst, NULL, MS_BIND | MS_REC, NULL) < 0) {
    fprintf(stderr, "wasmdbox-enter: mount --rbind %s -> %s failed: %s\n",
            src, dst, strerror(errno));
    exit(126);
  }
  if (read_only) {
    if (mount(NULL, dst, NULL, MS_REMOUNT | MS_BIND | MS_REC | MS_RDONLY, NULL) <
        0) {
      fprintf(stderr, "wasmdbox-enter: remount ro %s failed: %s\n", dst,
              strerror(errno));
      exit(126);
    }
  }
}

static void setup_pivot_root(const char *run_id, const struct bind_spec *binds,
                             int bind_count, bool share_tmp,
                             const char *script_file, bool fresh_proc,
                             bool isolate_home) {
  if (unshare(CLONE_NEWNS) < 0) die("unshare(CLONE_NEWNS)");
  if (mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL) < 0) {
    die("mount / MS_PRIVATE");
  }

  char staging[160];
  if (mkdir_p("/run/wasmdbox/roots", 0700) < 0) die("mkdir /run/wasmdbox/roots");
  snprintf(staging, sizeof(staging), "/run/wasmdbox/roots/%s", run_id);
  if (mkdir(staging, 0755) < 0 && errno != EEXIST) die("mkdir staging");

  if (mount("tmpfs", staging, "tmpfs", MS_NOSUID | MS_NODEV,
            "mode=0755,size=16m") < 0) {
    die("mount staging tmpfs");
  }

  /* Mirror standard system top-level entries, excluding /mnt, /data, /run, /tmp, /proc. */
  const char *sys_entries[] = {"bin",  "sbin", "usr",  "lib", "lib64",
                               "etc",  "var",  "opt",  "home", "dev",
                               "sys",  "root", NULL};
  for (int i = 0; sys_entries[i] != NULL; i++) {
    if (isolate_home && strcmp(sys_entries[i], "home") == 0) continue;
    char src[PATH_MAX], dst[PATH_MAX];
    snprintf(src, sizeof(src), "/%s", sys_entries[i]);
    snprintf(dst, sizeof(dst), "%s/%s", staging, sys_entries[i]);
    struct stat st;
    if (lstat(src, &st) < 0) continue;
    if (S_ISLNK(st.st_mode)) {
      char link_target[PATH_MAX];
      ssize_t n = readlink(src, link_target, sizeof(link_target) - 1);
      if (n < 0) die("readlink system entry");
      link_target[n] = '\0';
      if (symlink(link_target, dst) < 0) die("symlink system entry");
    } else if (S_ISDIR(st.st_mode)) {
      if (mkdir(dst, 0755) < 0) die("mkdir system entry");
      bind_mount(src, dst, false);
    }
  }

  /* Isolated disposable /home/user when requested (e.g., local-javascript). */
  if (isolate_home) {
    char home_dst[PATH_MAX], user_home[PATH_MAX];
    snprintf(home_dst, sizeof(home_dst), "%s/home", staging);
    if (mkdir(home_dst, 0755) < 0) die("mkdir staging /home");
    if (mount("tmpfs", home_dst, "tmpfs", MS_NOSUID | MS_NODEV,
              "mode=0755,size=16m") < 0) {
      die("mount isolated /home tmpfs");
    }
    snprintf(user_home, sizeof(user_home), "%s/home/user", staging);
    if (mkdir(user_home, 0700) < 0) die("mkdir isolated /home/user");
    if (chown(user_home, 1000, 1000) < 0) die("chown isolated /home/user");
  }

  /* /proc: mount fresh procfs inside the per-run PID namespace so processes
   * cannot inspect other runs' /proc/<pid>/root or /proc/<pid>/environ. */
  char proc_dst[PATH_MAX];
  snprintf(proc_dst, sizeof(proc_dst), "%s/proc", staging);
  if (mkdir(proc_dst, 0555) < 0) die("mkdir staging /proc");
  if (fresh_proc) {
    if (mount("proc", proc_dst, "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, NULL) < 0) {
      die("mount fresh /proc");
    }
  } else {
    bind_mount("/proc", proc_dst, false);
  }

  /* Private /dev/shm and /var/tmp on unprivileged non-shared runs to prevent cross-run leakage. */
  if (!share_tmp) {
    char shm_dst[PATH_MAX];
    snprintf(shm_dst, sizeof(shm_dst), "%s/dev/shm", staging);
    if (mkdir_p(shm_dst, 01777) == 0) {
      (void)mount("tmpfs", shm_dst, "tmpfs", MS_NOSUID | MS_NODEV, "mode=1777,size=64m");
    }
    char vartmp_dst[PATH_MAX];
    snprintf(vartmp_dst, sizeof(vartmp_dst), "%s/var/tmp", staging);
    if (mkdir_p(vartmp_dst, 01777) == 0) {
      (void)mount("tmpfs", vartmp_dst, "tmpfs", MS_NOSUID | MS_NODEV, "mode=1777");
    }
  }

  /* /tmp: fresh private tmpfs per foreground command, or shared if requested. */
  char tmp_dst[PATH_MAX];
  snprintf(tmp_dst, sizeof(tmp_dst), "%s/tmp", staging);
  if (mkdir(tmp_dst, 01777) < 0) die("mkdir staging /tmp");
  if (share_tmp) {
    bind_mount("/tmp", tmp_dst, false);
  } else {
    if (mount("tmpfs", tmp_dst, "tmpfs", MS_NOSUID | MS_NODEV, "mode=1777") < 0) {
      die("mount private /tmp");
    }
  }

  /* /run: clean tmpfs containing ONLY /run/wasmdbox/ca (RO) and optional job script (RO). */
  char run_dst[PATH_MAX];
  snprintf(run_dst, sizeof(run_dst), "%s/run", staging);
  if (mkdir(run_dst, 0755) < 0) die("mkdir staging /run");
  if (mount("tmpfs", run_dst, "tmpfs", MS_NOSUID | MS_NODEV,
            "mode=0755,size=8m") < 0) {
    die("mount staging /run");
  }
  struct stat ca_st;
  if (stat("/run/wasmdbox/ca", &ca_st) == 0 && S_ISDIR(ca_st.st_mode)) {
    char ca_dst[PATH_MAX];
    snprintf(ca_dst, sizeof(ca_dst), "%s/run/wasmdbox/ca", staging);
    if (mkdir_p(ca_dst, 0755) < 0) die("mkdir staging ca");
    bind_mount("/run/wasmdbox/ca", ca_dst, true);
  }
  if (script_file && script_file[0]) {
    char job_dir[PATH_MAX], job_dst[PATH_MAX];
    snprintf(job_dir, sizeof(job_dir), "%s/run/wasmdbox", staging);
    if (mkdir_p(job_dir, 0755) < 0) die("mkdir staging job dir");
    snprintf(job_dst, sizeof(job_dst), "%s/run/wasmdbox/job", staging);
    int jfd = open(job_dst, O_CREAT | O_WRONLY | O_CLOEXEC, 0444);
    if (jfd < 0) die("create staging job file");
    close(jfd);
    bind_mount(script_file, job_dst, true);
  }

  /* Explicit per-run virtual root mounts (missing roots remain ENOENT). */
  for (int i = 0; i < bind_count; i++) {
    char dst[PATH_MAX];
    snprintf(dst, sizeof(dst), "%s%s", staging, binds[i].dst);
    if (mkdir_p(dst, 0755) < 0) die("mkdir bind target");
    bind_mount(binds[i].src, dst, binds[i].read_only);
  }

  /* Pivot root and detach old root so /mnt/wasmdbox and /data/distros disappear. */
  char oldroot[PATH_MAX];
  snprintf(oldroot, sizeof(oldroot), "%s/.oldroot", staging);
  if (mkdir(oldroot, 0700) < 0) die("mkdir .oldroot");
  if (chdir(staging) < 0) die("chdir staging");
  if (syscall(SYS_pivot_root, ".", ".oldroot") < 0) die("pivot_root");
  if (chdir("/") < 0) die("chdir /");
  if (umount2("/.oldroot", MNT_DETACH) < 0) die("umount2 .oldroot");
  if (rmdir("/.oldroot") < 0) die("rmdir .oldroot");
}

static void parse_bind(const char *arg, struct bind_spec *out) {
  const char *c1 = strchr(arg, ':');
  if (!c1) die_msg("invalid --bind (expected src:dst:rw|ro)");
  const char *c2 = strchr(c1 + 1, ':');
  if (!c2) die_msg("invalid --bind (expected src:dst:rw|ro)");
  size_t s_len = (size_t)(c1 - arg);
  size_t d_len = (size_t)(c2 - (c1 + 1));
  if (s_len == 0 || s_len >= sizeof(out->src) || d_len == 0 ||
      d_len >= sizeof(out->dst)) {
    die_msg("invalid --bind length");
  }
  memcpy(out->src, arg, s_len);
  out->src[s_len] = '\0';
  memcpy(out->dst, c1 + 1, d_len);
  out->dst[d_len] = '\0';
  if (!valid_abs_path(out->src) || !valid_abs_path(out->dst)) {
    die_msg("invalid --bind path");
  }
  const char *mode = c2 + 1;
  if (strcmp(mode, "ro") == 0) {
    out->read_only = true;
  } else if (strcmp(mode, "rw") == 0) {
    out->read_only = false;
  } else {
    die_msg("invalid --bind mode (must be rw or ro)");
  }
}

int main(int argc, char **argv) {
  if (argc >= 3 && strcmp(argv[1], "--cleanup") == 0) {
    int timeout_ms = 5000;
    if (argc >= 5 && strcmp(argv[3], "--timeout-ms") == 0) {
      timeout_ms = atoi(argv[4]);
      if (timeout_ms < 100) timeout_ms = 100;
    }
    return cleanup_run(argv[2], timeout_ms);
  }

  const char *run_id = NULL;
  const char *cwd = "/home/user";
  const char *memory_max = NULL;
  const char *pids_max = NULL;
  const char *script_file = NULL;
  bool isolate_net = false;
  bool isolate_home = false;
  bool privileged = false;
  bool share_tmp = false;
  struct bind_spec binds[MAX_BINDS];
  int bind_count = 0;

  int i = 1;
  for (; i < argc; i++) {
    if (strcmp(argv[i], "--") == 0) {
      i++;
      break;
    } else if (strcmp(argv[i], "--run-id") == 0 && i + 1 < argc) {
      run_id = argv[++i];
    } else if (strcmp(argv[i], "--cwd") == 0 && i + 1 < argc) {
      cwd = argv[++i];
    } else if (strcmp(argv[i], "--memory-max") == 0 && i + 1 < argc) {
      memory_max = argv[++i];
    } else if (strcmp(argv[i], "--pids-max") == 0 && i + 1 < argc) {
      pids_max = argv[++i];
    } else if (strcmp(argv[i], "--script-file") == 0 && i + 1 < argc) {
      script_file = argv[++i];
    } else if (strcmp(argv[i], "--bind") == 0 && i + 1 < argc) {
      if (bind_count >= MAX_BINDS) die_msg("too many --bind flags");
      parse_bind(argv[++i], &binds[bind_count++]);
    } else if (strcmp(argv[i], "--isolate-net") == 0) {
      isolate_net = true;
    } else if (strcmp(argv[i], "--isolate-home") == 0) {
      isolate_home = true;
    } else if (strcmp(argv[i], "--privileged") == 0) {
      privileged = true;
    } else if (strcmp(argv[i], "--share-tmp") == 0) {
      share_tmp = true;
    } else {
      die_msg("unknown flag");
    }
  }

  if (!valid_run_id(run_id)) die_msg("missing or invalid --run-id");
  if (!valid_abs_path(cwd)) die_msg("invalid --cwd");
  if (i >= argc) die_msg("missing command after --");

  setup_cgroup(run_id, memory_max, pids_max);
  if (isolate_net) {
    isolate_network_and_vsock();
  }

  /* For unprivileged runs, create a per-run PID namespace so /proc only exposes
   * processes inside this run (closing /proc/<other-pid>/root and /environ). */
  if (!privileged) {
    if (unshare(CLONE_NEWPID) < 0) die("unshare(CLONE_NEWPID)");
    pid_t pid = fork();
    if (pid < 0) die("fork into PID namespace");
    if (pid > 0) {
      g_child_pid = pid;
      signal(SIGTERM, forward_signal);
      signal(SIGINT, forward_signal);
      signal(SIGHUP, forward_signal);
      int status = 0;
      while (waitpid(pid, &status, 0) < 0) {
        if (errno == EINTR) continue;
        return 126;
      }
      if (WIFEXITED(status)) return WEXITSTATUS(status);
      if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
      return 1;
    }
  }

  setup_pivot_root(run_id, binds, bind_count, share_tmp || privileged,
                   script_file, !privileged, isolate_home && !privileged);

  if (!privileged) {
    if (setgroups(0, NULL) < 0) die("setgroups");
    if (setgid(1000) < 0) die("setgid(1000)");
    if (setuid(1000) < 0) die("setuid(1000)");
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) die("PR_SET_NO_NEW_PRIVS");
    install_vsock_seccomp_filter();
  }

  if (chdir(cwd) < 0) {
    fprintf(stderr, "wasmdbox-enter: chdir(%s) failed: %s\n", cwd,
            strerror(errno));
    return 126;
  }

  execvp(argv[i], &argv[i]);
  int saved = errno;
  fprintf(stderr, "wasmdbox-enter: exec(%s) failed: %s\n", argv[i],
          strerror(saved));
  return (saved == ENOENT) ? 127 : 126;
}
