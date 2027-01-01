#define _GNU_SOURCE
#include <assert.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdarg.h>
#include <sys/syscall.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static int blocked(void) {
	sigset_t set;
	assert(!sigprocmask(SIG_SETMASK, NULL, &set));
	return sigismember(&set, SIGTERM);
}

#ifdef PROBE
int main(int argc, char **argv) {
	assert(!blocked());
	for (int i = 0; i <= 2; i++) assert(fcntl(i, F_GETFD) >= 0);
	assert(fcntl(99, F_GETFD) < 0 && errno == EBADF);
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

static int before;

__attribute__((constructor)) static void setup(void) {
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
	assert(waitpid(-1, NULL, WNOHANG) == -1 && errno == ECHILD);
	assert(before == descriptors());
}
#endif
