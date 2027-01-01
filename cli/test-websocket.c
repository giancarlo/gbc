#include <errno.h>
#include <unistd.h>

ssize_t __real_read(int, void *, size_t);
ssize_t __real_write(int, const void *, size_t);

static ssize_t limited(int *attempt, size_t size) {
	switch (++*attempt % 5) {
	case 1: return size > 1 ? 1 : size;
	case 2: errno = EINTR; return -1;
	case 3: errno = EAGAIN; return -1;
	default: return size;
	}
}

ssize_t __wrap_read(int fd, void *bytes, size_t size) {
	static int attempt;
	ssize_t n = fd > STDERR_FILENO ? limited(&attempt, size) : (ssize_t) size;
	return n < 0 ? n : __real_read(fd, bytes, n);
}

ssize_t __wrap_write(int fd, const void *bytes, size_t size) {
	static int attempt;
	ssize_t n = fd > STDERR_FILENO ? limited(&attempt, size) : (ssize_t) size;
	return n < 0 ? n : __real_write(fd, bytes, n);
}
