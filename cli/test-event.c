#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

int __real_close(int);
int __real_poll(struct pollfd *, nfds_t, int);

static int live, cycles, fail_clock, ms, stalled[4096];

int __wrap_open(const char *path, int flags, ...) {
	int p[2];
	assert(!pipe2(p, O_NONBLOCK | O_CLOEXEC));
	assert(p[0] < 4096);
	if (!strcmp(path, "stall")) stalled[p[0]] = p[1];
	else {
		assert(write(p[1], "x", 1) == 1);
		assert(!__real_close(p[1]));
	}
	if (!strcmp(path, "expire")) ms = 10;
	if (!strcmp(path, "clock")) { assert(!live); fail_clock = 1; }
	live++;
	return p[0];
}

int __wrap_flock(int fd, int op) { return 0; }

int __wrap_close(int fd) {
	if (fd < 4096 && stalled[fd]) {
		assert(!__real_close(stalled[fd]));
		stalled[fd] = 0;
	}
	live--;
	return __real_close(fd);
}

int __wrap_clock_gettime(clockid_t id, struct timespec *t) {
	if (fail_clock) {
		fail_clock = 0;
		return -1;
	}
	*t = (struct timespec){1, ms * 1000000};
	return 0;
}

int __wrap_poll(struct pollfd *fds, nfds_t n, int timeout) {
	assert(timeout != 99);
	if (timeout == 2 || timeout == 81) {
		cycles += timeout == 81;
		errno = timeout == 2 ? EINTR : EIO;
		return -1;
	}
	if (timeout == 3) fail_clock = 1;
	if (timeout == 5) ms += 5;
	assert(timeout <= 5);
	return __real_poll(fds, n, 0);
}

__attribute__((destructor)) static void verify(void) {
	assert(!live && cycles == 100 && ms == 15 && !fail_clock);
}
