#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdarg.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <unistd.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/un.h>

void *__real_malloc(size_t);
void *__real_calloc(size_t, size_t);
void __real_free(void *);
int __real_socket(int, int, int);
int __real_connect(int, const struct sockaddr *, socklen_t);
int __real_getpeername(int, struct sockaddr *, socklen_t *);
int __real_accept4(int, struct sockaddr *, socklen_t *, int);
int __real_close(int);
int __real_fcntl(int, int, ...);
int __real_openat(int, const char *, int, ...);
int __real_listen(int, int);
int __real_unlink(const char *);
static int unix_faults, failed_listen, failed_unlink;
static struct stat original;
static struct rlimit original_limit;
static int limited_fd = -1;

static void stale(const char *path) {
	struct sockaddr_un addr = { .sun_family = AF_UNIX };
	strcpy(addr.sun_path, path);
	int fd = __real_socket(AF_UNIX, SOCK_STREAM, 0);
	assert(!bind(fd, (struct sockaddr *)&addr, sizeof(addr)));
	assert(!__real_close(fd));
}

__attribute__((constructor)) static void setup(void) {
	if (!getenv("UNIX_FAULTS")) return;
	unix_faults = 1;
	stale("stale");
	assert(!mkdir("dir", 0700));
	assert(!__real_close(__real_openat(AT_FDCWD, "file", O_CREAT | O_WRONLY, 0600)));
	assert(!symlink("file", "link"));
	assert(!getrlimit(RLIMIT_NOFILE, &original_limit));
	limited_fd = __real_socket(AF_UNIX, SOCK_STREAM, 0);
	assert(limited_fd >= 0 && !__real_close(limited_fd));
	struct rlimit limit = original_limit;
	limit.rlim_cur = limited_fd + 1;
	assert(!setrlimit(RLIMIT_NOFILE, &limit));
}

static int live, descriptors, connects, accepted, attempts, checks, fail, reuse = -1;
static int faults(void) { return getenv("TCP_FAULTS") != NULL; }

void *__wrap_malloc(size_t size) {
	void *p = __real_malloc(size);
	live += p != NULL;
	return p;
}

void *__wrap_calloc(size_t n, size_t size) {
	if (unix_faults == 1) { unix_faults++; return NULL; }
	if (fail) {
		fail = 0;
		return NULL;
	}
	void *p = __real_calloc(n, size);
	live += p != NULL;
	return p;
}

void __wrap_free(void *p) {
	live -= p != NULL;
	__real_free(p);
}

static int track(int fd) {
	assert(fd >= 0);
	assert(fcntl(fd, F_GETFL) & O_NONBLOCK);
	assert(fcntl(fd, F_GETFD) & FD_CLOEXEC);
	descriptors++;
	return fd;
}

int __wrap_fcntl(int fd, int cmd, ...) {
	if (cmd == F_GETFL || cmd == F_GETFD) return __real_fcntl(fd, cmd);
	assert(cmd == F_DUPFD_CLOEXEC || cmd == F_SETFL);
	va_list args;
	va_start(args, cmd);
	int arg = va_arg(args, int);
	va_end(args);
	int rc = __real_fcntl(fd, cmd, arg);
	if (cmd == F_DUPFD_CLOEXEC && rc >= 0) return track(rc);
	return rc;
}

int __wrap_socket(int domain, int type, int protocol) {
	int fd = track(__real_socket(domain, type, protocol));
	if (reuse >= 0) {
		assert(fd == reuse);
		reuse = -1;
	}
	return fd;
}

int __wrap_close(int fd) {
	assert(!__real_close(fd));
	descriptors--;
	if (fd == limited_fd) {
		struct stat st;
		assert(!descriptors);
		assert(lstat("limited", &st) && errno == ENOENT);
		assert(!setrlimit(RLIMIT_NOFILE, &original_limit));
		limited_fd = -1;
	}
	if (faults() && !connects) reuse = fd;
	return 0;
}

int __wrap_connect(int fd, const struct sockaddr *addr, socklen_t size) {
	connects++;
	if (faults() || unix_faults) {
		int size = 4096;
		assert(!setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &size, sizeof(size)));
	}
	if (faults() && connects == 1) {
		errno = ECONNREFUSED;
		return -1;
	}
	int rc = __real_connect(fd, addr, size);
	if (unix_faults) return rc;
	assert(!rc || errno == EINPROGRESS);
	if (!faults() && connects == 1) {
		struct pollfd wait = {fd, POLLOUT, 0};
		assert(poll(&wait, 1, 2000) == 1 && wait.revents == POLLOUT);
		return 0;
	}
	return rc;
}

int __wrap_getpeername(int fd, struct sockaddr *addr, socklen_t *size) {
	checks++;
	if (faults() && checks == 1) {
		errno = ENOTCONN;
		return -1;
	}
	if (faults() && checks == 2) fail = 1;
	return __real_getpeername(fd, addr, size);
}

int __wrap_accept4(int fd, struct sockaddr *addr, socklen_t *size, int flags) {
	if (faults() && !attempts++) {
		errno = EINTR;
		return -1;
	}
	int peer = __real_accept4(fd, addr, size, flags);
	if (peer < 0) return peer;
	accepted++;
	if (faults()) {
		struct linger reset = {1, 0};
		assert(!setsockopt(peer, SOL_SOCKET, SO_LINGER, &reset, sizeof(reset)));
	}
	return track(peer);
}

int __wrap_openat(int dir, const char *path, int flags, ...) {
	assert((flags & (O_PATH | O_CLOEXEC | O_NOFOLLOW)) == (O_PATH | O_CLOEXEC | O_NOFOLLOW));
	int fd = __real_openat(dir, path, flags);
	assert(fd >= 0);
	descriptors++;
	return fd;
}

int __wrap_listen(int fd, int backlog) {
	struct sockaddr_un addr;
	socklen_t len = sizeof(addr);
	if (!unix_faults) return __real_listen(fd, backlog);
	assert(!getsockname(fd, (struct sockaddr *)&addr, &len));
	char *path = addr.sun_path;
	if (!strcmp(path, "retry") && !failed_listen++) return -1;
	if (!strncmp(path, "replace", 7)) {
		assert(!__real_unlink(path));
		if (!strcmp(path, "replace-file")) assert(!__real_close(__real_openat(AT_FDCWD, path, O_CREAT | O_WRONLY, 0600)));
		if (!strcmp(path, "replace-link")) assert(!symlink("file", path));
		if (!strcmp(path, "replace-socket")) {
			stale(path);
			assert(!lstat(path, &original));
		}
		if (!strcmp(path, "replace-fail")) {
			assert(!symlink("file", path));
			return -1;
		}
	}
	return __real_listen(fd, backlog);
}

int __wrap_unlink(const char *path) {
	if (!strcmp(path, "keep")) {
		assert(!failed_unlink++);
		errno = EACCES;
		return -1;
	}
	return __real_unlink(path);
}

int __wrap_open(const char *path, int flags, ...) {
	int pair[2];
	assert(!pipe2(pair, O_NONBLOCK | O_CLOEXEC));
	assert(write(pair[1], "a", 1) == 1);
	assert(!__real_close(pair[1]));
	return track(pair[0]);
}

int __wrap_flock(int fd, int mode) { return 0; }

__attribute__((destructor)) static void verify(void) {
	assert(!live && !descriptors && !fail);
	if (unix_faults) {
		struct stat st;
		assert(limited_fd == -1);
		assert(accepted >= 100 && connects >= 200 && failed_listen == 2 && failed_unlink == 1);
		assert(!lstat("stale", &st) && S_ISSOCK(st.st_mode));
		assert(!lstat("file", &st) && S_ISREG(st.st_mode));
		assert(!lstat("dir", &st) && S_ISDIR(st.st_mode));
		assert(!lstat("link", &st) && S_ISLNK(st.st_mode));
		assert(!lstat("replace-file", &st) && S_ISREG(st.st_mode));
		assert(!lstat("replace-link", &st) && S_ISLNK(st.st_mode));
		assert(!lstat("replace-fail", &st) && S_ISLNK(st.st_mode));
		assert(!lstat("replace-socket", &st) && st.st_ino == original.st_ino);
		assert(!lstat("keep", &st) && S_ISSOCK(st.st_mode));
		assert(lstat("replace-missing", &st) && errno == ENOENT);
		assert(lstat("service", &st) && errno == ENOENT);
	} else if (faults()) {
		assert(connects == 103 && attempts == 4 && checks == 4 && accepted == 2);
	} else {
		assert(connects == 100 && accepted == 100);
	}
}
