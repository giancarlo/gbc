#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

void *__real_malloc(size_t);
void *__real_calloc(size_t, size_t);
void __real_free(void *);
int __real_close(int);
int __real_poll(struct pollfd *, nfds_t, int);

static int live, handles, fail_alloc, fail_close = -1, reuse = -1;
static int interrupts, failures, cycles, paired = -1;

void *__wrap_malloc(size_t size) {
	if (fail_alloc && size == sizeof(struct pollfd)) {
		fail_alloc = 0;
		return NULL;
	}
	void *p = __real_malloc(size);
	live += p != NULL;
	return p;
}

void *__wrap_calloc(size_t n, size_t size) {
	void *p = __real_calloc(n, size);
	live += p != NULL;
	return p;
}

void __wrap_free(void *p) {
	live -= p != NULL;
	__real_free(p);
}

int __wrap_open(const char *name, int flags, ...) {
	handles++;
	if (!strcmp(name, "drain")) {
		assert(paired >= 0);
		int fd = paired;
		paired = -1;
		return fd;
	}
	int pair[2];
	assert(!pipe2(pair, O_NONBLOCK | O_CLOEXEC));
	int r = pair[0], w = pair[1];
	if (!strcmp(name, "stalled")) {
		paired = w;
		return r;
	}
	if (!strcmp(name, "full")) {
		assert(paired == -1);
		paired = r;
		char data[4096] = {0};
		while (write(w, data, sizeof(data)) > 0) {}
		assert(errno == EAGAIN);
		return w;
	}
	if (!strcmp(name, "broken")) {
		assert(!__real_close(r));
		return w;
	}
	if (!strcmp(name, "cycle")) cycles++;
	if (!strcmp(name, "fail")) fail_close = r;
	if (!strcmp(name, "replacement")) {
		assert(r == reuse);
		reuse = -1;
	}
	assert(write(w, "x", 1) == 1);
	assert(!__real_close(w));
	return r;
}

int __wrap_flock(int fd, int operation) {
	return 0;
}

int __wrap_close(int fd) {
	handles--;
	assert(!__real_close(fd));
	if (fd != fail_close) return 0;
	fail_close = -1;
	reuse = fd;
	errno = EIO;
	return -1;
}

int __wrap_poll(struct pollfd *fds, nfds_t n, int timeout) {
	if (timeout == 80 || timeout == 81) {
		if (timeout == 80) interrupts++;
		else failures++;
		errno = timeout == 80 ? EINTR : EIO;
		return -1;
	}
	if (timeout == 82) fail_alloc = 1;
	if (timeout == 83) assert(n == 2);
	if (timeout == 84 || timeout == 85) {
		assert(n == 3);
		assert(fds[0].events == POLLIN);
		assert(fds[1].events == POLLOUT);
		assert(fds[2].events == (POLLIN | POLLOUT));
		if (timeout == 85) return 0;
		fds[0].revents = POLLIN | POLLHUP;
		fds[1].revents = POLLOUT | POLLERR;
		fds[2].revents = POLLNVAL;
		return 3;
	}
	assert(timeout >= 0 && timeout < 84);
	return __real_poll(fds, n, timeout);
}

__attribute__((destructor)) static void verify(void) {
	assert(interrupts == 1 && failures == 1 && cycles == 100);
	assert(!fail_alloc && fail_close == -1 && reuse == -1 && paired == -1);
	assert(!live && !handles);
}
