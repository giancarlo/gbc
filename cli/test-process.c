#define _GNU_SOURCE
#include <assert.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <poll.h>
#include <stdarg.h>
#include <sys/syscall.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <sys/prctl.h>
#include <unistd.h>

static int blocked(void) {
	sigset_t set;
	assert(!sigprocmask(SIG_SETMASK, NULL, &set));
	return sigismember(&set, SIGTERM);
}

#ifdef PROBE
static pid_t controller;
static void notify(int signal) {
	kill(controller, SIGTERM);
}

static void cooperate(int signal) {
	_exit(23);
}

int main(int argc, char **argv) {
	assert(!blocked());
	for (int i = 0; i <= 2; i++) assert(fcntl(i, F_GETFD) >= 0);
	assert(fcntl(99, F_GETFD) < 0 && errno == EBADF);
	if (argc == 2 && !strcmp(argv[1], "tree")) {
		assert(getsid(0) == getpid());
		controller = getppid();
		assert(signal(SIGUSR1, notify) != SIG_ERR);
		pid_t member = fork();
		assert(member >= 0);
		if (member) notify(0);
		alarm(5);
		for (;;) pause();
	}
	if (argc == 2 && !strcmp(argv[1], "member")) {
		controller = getppid();
		pid_t member = fork();
		assert(member >= 0);
		if (member) return 31;
		assert(signal(SIGTERM, SIG_IGN) != SIG_ERR);
		notify(0);
		alarm(5);
		for (;;) pause();
	}
	if (argc == 2 && (!strcmp(argv[1], "exit") || !strcmp(argv[1], "ignore"))) {
		controller = getppid();
		assert(signal(SIGTERM, *argv[1] == 'e' ? cooperate : SIG_IGN) != SIG_ERR);
		notify(0);
		alarm(5);
		for (;;) pause();
	}
	if (argc == 2) {
		assert(!strcmp(argv[1], "pause"));
		pause();
		return 1;
	}
	if (argc == 4) {
		assert(!strcmp(argv[0], "../probe"));
		assert(!strcmp(argv[1], "one two"));
		assert(!strcmp(argv[2], "*;$(exit 9)"));
		assert(!strcmp(argv[3], ""));
		assert(!strcmp(environ[0], "VALUE=a=b") && !environ[1]);
		return 127;
	}
	assert(argc == 1);
	if (!environ[0]) return 42;
	assert(!strcmp(getenv("VALUE"), "parent"));
	raise(SIGTERM);
	return 1;
}
#else
static int fail_next;
int __real_flock(int, int);
int __wrap_flock(int fd, int op) {
	int rc = __real_flock(fd, op);
	if (!rc) fail_next = 1;
	return rc;
}

void *__real_calloc(size_t, size_t);
void *__wrap_calloc(size_t count, size_t size) {
	if (!fail_next) return __real_calloc(count, size);
	fail_next = 0;
	errno = ENOMEM;
	return NULL;
}

#if defined(FALLBACK) && !defined(LIMITED)
static int pending_group, interrupted;

int __real_poll(struct pollfd *, nfds_t, int);
int __wrap_poll(struct pollfd *fds, nfds_t count, int ms) {
	if (ms > 0 && ms <= 100 && !interrupted) {
		interrupted = 1;
		errno = EINTR;
		return -1;
	}
	return __real_poll(fds, count, ms);
}
#endif

#ifdef FALLBACK
long __real_syscall(long number, ...);
long __wrap_syscall(long number, ...) {
	if (number == SYS_getdents64) {
		va_list args;
		va_start(args, number);
		int fd = va_arg(args, int);
		void *buffer = va_arg(args, void *);
		long size = va_arg(args, long);
		va_end(args);
		return __real_syscall(number, fd, buffer, size);
	}
	if (number == 434 || number == 424) {
		va_list args;
		va_start(args, number);
		int id = va_arg(args, int);
		int value = va_arg(args, int);
		void *info = number == 424 ? va_arg(args, void *) : NULL;
		int flags = number == 424 ? va_arg(args, int) : 0;
		va_end(args);
#ifdef NO_PIDFD
		assert(number == 434);
		errno = ENOSYS;
		return -1;
#elif defined(NO_GROUP)
		if (flags) {
			errno = EINVAL;
			return -1;
		}
#endif
#ifndef LIMITED
		if (flags && value == SIGTERM) {
			assert(!pending_group);
			pending_group = id;
		}
		if (pending_group && flags && value == SIGKILL) {
			assert(id == pending_group);
			pending_group = 0;
		}
#endif
		return __real_syscall(number, id, value, info, flags);
	}
	assert(number == 436);
	errno = ENOSYS;
	return -1;
}

#endif

static int descriptors(void) {
	DIR *dir = opendir("/proc/self/fd");
	assert(dir);
	int count = 0;
	while (readdir(dir)) count++;
	closedir(dir);
	return count;
}

#ifdef NO_SOCKET
int __wrap_socketpair(int domain, int type, int protocol, int *fds) {
	errno = EPERM;
	return -1;
}
#endif

static int before, groups;

__attribute__((constructor)) static void setup(void) {
#ifndef LIMITED
	int fd = syscall(434, getpid(), 0);
	int individual = fd >= 0 && syscall(424, fd, 0, NULL, 0) == 0;
#ifndef NO_SOCKET
	groups = individual && (!syscall(424, fd, 0, NULL, 4) || errno == ESRCH);
#endif
	if (fd >= 0) close(fd);
	if (groups) assert(!prctl(PR_SET_CHILD_SUBREAPER, 1));
	assert(!setenv("TEST_PIDFD", individual ? "yes" : "no", 1));
	assert(!setenv("TEST_GROUP", groups ? "yes" : "no", 1));
#endif
	assert(dup2(1, 99) == 99);
	sigset_t set;
	sigemptyset(&set);
	sigaddset(&set, SIGTERM);
	assert(!sigprocmask(SIG_BLOCK, &set, NULL));
	before = descriptors();
}

__attribute__((destructor)) static void verify(void) {
	assert(blocked() && fcntl(99, F_GETFD) >= 0);
	assert(!strcmp(getenv("VALUE"), "parent"));
	assert(!access("./probe", X_OK));
	for (int i = 0; groups && i < 8; i++) {
		int status;
		assert(wait(&status) > 0 && WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL);
	}
	assert(waitpid(-1, NULL, WNOHANG) == -1 && errno == ECHILD);
	assert(before == descriptors());
}
#endif
