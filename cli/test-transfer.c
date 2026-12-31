#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <unistd.h>

int __real_pipe2(int *, int);
ssize_t __real_read(int, void *, size_t);
ssize_t __real_write(int, const void *, size_t);

static int reader = -1, writer = -1;

static void check_pipe_state(int blocked) {
	sigset_t mask, pending;
	struct sigaction action;
	assert(!sigprocmask(SIG_BLOCK, NULL, &mask));
	assert(sigismember(&mask, SIGPIPE) == blocked);
	assert(!sigpending(&pending));
	assert(sigismember(&pending, SIGPIPE) == blocked);
	assert(!sigaction(SIGPIPE, NULL, &action));
	assert(action.sa_handler == SIG_DFL);
}

int __wrap_pipe2(int *fds, int flags) {
	assert(!__real_pipe2(fds, flags));
	reader = fds[0];
	writer = fds[1];
	int capacity = fcntl(writer, F_SETPIPE_SZ, 4096);
	assert(capacity > 0 && capacity < 131072);
	assert(signal(SIGPIPE, SIG_DFL) != SIG_ERR);
	assert(!fcntl(reader, F_SETFL, O_APPEND));
	return 0;
}

ssize_t __wrap_read(int fd, void *data, size_t size) {
	assert(size > 0);
	if (fd != reader) return __real_read(fd, data, size);
	int flags = O_NONBLOCK | O_APPEND;
	assert((fcntl(fd, F_GETFL) & flags) == flags);
	static int reads;
	if (++reads == 1) {
		errno = EINTR;
		return -1;
	}
	sigset_t set;
	sigemptyset(&set);
	sigaddset(&set, SIGPIPE);
	if (reads == 2) {
		check_pipe_state(0);
		assert(!sigprocmask(SIG_BLOCK, &set, NULL));
		assert(!raise(SIGPIPE));
	} else {
		check_pipe_state(1);
		int sig;
		assert(!sigwait(&set, &sig) && sig == SIGPIPE);
		assert(!sigprocmask(SIG_UNBLOCK, &set, NULL));
		reader = -1;
	}
	errno = EINTR;
	return -1;
}

ssize_t __wrap_write(int fd, const void *data, size_t size) {
	assert(size > 0);
	if (fd != writer) return __real_write(fd, data, size);
	assert(fcntl(fd, F_GETFL) & O_NONBLOCK);
	static int attempts;
	if (++attempts == 1) {
		errno = EINTR;
		return -1;
	}
	if (attempts == 2) {
		assert(!raise(SIGPIPE));
		errno = EPIPE;
		return -1;
	}
	if (attempts == 3 || attempts == 4) {
		assert(size == 8);
		assert(!raise(SIGPIPE));
		return 3;
	}
	assert(size == 131072);
	writer = -1;
	return __real_write(fd, data, size);
}

__attribute__((destructor)) static void check_restored(void) {
	check_pipe_state(0);
}
