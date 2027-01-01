export const childRuntime = `declare i32 @waitpid(i32, ptr, i32)
declare i32 @kill(i32, i32)
define internal i32 @gb.wait(ptr %slot, i32 %flags) {
entry:
  %pid = load i32, ptr %slot
  %status = getelementptr i32, ptr %slot, i32 1
  %active = icmp sgt i32 %pid, 0
  br i1 %active, label %wait, label %cached
wait:
  %rc = call i32 @waitpid(i32 %pid, ptr %status, i32 %flags)
  %failed = icmp slt i32 %rc, 0
  br i1 %failed, label %error, label %check
error:
  %errno = call ptr @__errno_location()
  %code = load i32, ptr %errno
  %retry = icmp eq i32 %code, 4
  br i1 %retry, label %wait, label %failure
failure:
  %gone = icmp eq i32 %code, 10
  br i1 %gone, label %lost, label %io
lost:
  store i32 -3, ptr %status
  store i32 0, ptr %slot
  br label %io
io:
  ret i32 -3
check:
  %ready = icmp eq i32 %rc, %pid
  br i1 %ready, label %reaped, label %running
running:
  ret i32 -2
reaped:
  store i32 0, ptr %slot
  br label %cached
cached:
  %value = load i32, ptr %status
  ret i32 %value
}
define internal void @gb.drop.child(ptr %object) {
entry:
  %slot = getelementptr %gb.heap, ptr %object, i32 1
  %pid = load i32, ptr %slot
  %active = icmp sgt i32 %pid, 0
  br i1 %active, label %check, label %done
check:
  %result = call i32 @gb.wait(ptr %slot, i32 1)
  %running = icmp eq i32 %result, -2
  br i1 %running, label %stop, label %done
stop:
  call i32 @kill(i32 %pid, i32 9)
  call i32 @gb.wait(ptr %slot, i32 0)
  br label %done
done:
  ret void
}`;

export function launchRuntime(nativePath: string, closeOnExec: number) {
	return `@environ = external global ptr
declare i32 @fork()
declare i64 @syscall(i64, ...)
declare i32 @sigprocmask(i32, ptr, ptr)
declare i32 @chdir(ptr)
declare i32 @execve(ptr, ptr, ptr)
declare void @_exit(i32) noreturn
define internal i32 @gb.cstring(ptr %object, ptr %out) {
start:
  %missing = icmp eq ptr %object, null
  br i1 %missing, label %empty, label %size
empty:
  %zero = call ptr @calloc(i64 1, i64 1)
  %failed = icmp eq ptr %zero, null
  store ptr %zero, ptr %out
  %rc = select i1 %failed, i32 -4, i32 0
  ret i32 %rc
size:
  %header = getelementptr %gb.heap, ptr %object, i32 0, i32 2
  %length = load i32, ptr %header
  %path = getelementptr %gb.heap, ptr %object, i32 1
  br label %entry
${nativePath}  store ptr %name, ptr %out
  ret i32 0
failure:
  ret i32 -4
}
define internal i32 @gb.vector(ptr %items, i64 %count, ptr %out) {
entry:
  br label %next
next:
  %i = phi i64 [ 0, %entry ], [ %inc, %copy ]
  %done = icmp eq i64 %i, %count
  br i1 %done, label %success, label %copy
copy:
  %from = getelementptr ptr, ptr %items, i64 %i
  %item = load ptr, ptr %from
  %to = getelementptr ptr, ptr %out, i64 %i
  %rc = call i32 @gb.cstring(ptr %item, ptr %to)
  %inc = add i64 %i, 1
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %next, label %failure
failure:
  ret i32 %rc
success:
  ret i32 0
}
define internal i32 @gb.spawn(ptr %path, ptr %args, i32 %argc, ptr %cwd, i32 %length, ptr %env, i32 %envc, i32 %inherit) {
entry:
  %useParent = icmp ne i32 %inherit, 0
  %rejected = icmp slt i32 %inherit, 0
  br i1 %rejected, label %invalid, label %allocate
invalid:
  ret i32 -2
allocate:
  %n = zext i32 %argc to i64
  %m = zext i32 %envc to i64
  %offset = add i64 %n, 2
  %end = add i64 %offset, %m
  %count = add i64 %end, 2
  %argv = call ptr @calloc(i64 %count, i64 8)
  %failed = icmp eq ptr %argv, null
  br i1 %failed, label %oom, label %executable
oom:
  ret i32 -4
executable:
  %envp = getelementptr ptr, ptr %argv, i64 %offset
  %dir = getelementptr ptr, ptr %envp, i64 %m
  %directory = getelementptr ptr, ptr %dir, i64 1
  %p = call i32 @gb.cstring(ptr %path, ptr %argv)
  %pathOk = icmp eq i32 %p, 0
  br i1 %pathOk, label %arguments, label %cleanup
arguments:
  %tail = getelementptr ptr, ptr %argv, i64 1
  %a = call i32 @gb.vector(ptr %args, i64 %n, ptr %tail)
  %argsOk = icmp eq i32 %a, 0
  br i1 %argsOk, label %environment, label %cleanup
environment:
  %e = call i32 @gb.vector(ptr %env, i64 %m, ptr %envp)
  %envOk = icmp eq i32 %e, 0
  br i1 %envOk, label %location, label %cleanup
location:
  %change = icmp ne i32 %length, 0
  br i1 %change, label %copy, label %launch
copy:
  %d = call i32 @gb.cstring(ptr %cwd, ptr %directory)
  %dirOk = icmp eq i32 %d, 0
  br i1 %dirOk, label %launch, label %cleanup
launch:
  %parent = load ptr, ptr @environ
  %vars = select i1 %useParent, ptr %parent, ptr %envp
  %where = load ptr, ptr %directory
  %pid = call i32 @gb.launch(ptr %argv, ptr %vars, ptr %where)
  br label %cleanup
cleanup:
  %result = phi i32 [ %p, %executable ], [ %a, %arguments ], [ %e, %environment ], [ %d, %copy ], [ %pid, %launch ]
  br label %release
release:
  %i = phi i64 [ 0, %cleanup ], [ %next, %release ]
  %slot = getelementptr ptr, ptr %argv, i64 %i
  %item = load ptr, ptr %slot
  call void @free(ptr %item)
  %next = add i64 %i, 1
  %done = icmp eq i64 %next, %count
  br i1 %done, label %finish, label %release
finish:
  call void @free(ptr %argv)
  ret i32 %result
}
@gb.fd.path = private constant [14 x i8] c"/proc/self/fd\\00"
declare i64 @getauxval(i64)
define internal i1 @gb.cloexec() {
entry:
  %platform = call i64 @getauxval(i64 15)
  %known = icmp ne i64 %platform, 0
  br i1 %known, label %arch, label %failure
arch:
  %string = inttoptr i64 %platform to ptr
  %first = load i8, ptr %string
  switch i8 %first, label %failure [ i8 97, label %arm64 i8 120, label %x64 ]
arm64:
  br label %open
x64:
  br label %open
open:
  %getdents64 = phi i64 [ 61, %arm64 ], [ 217, %x64 ]
  %buffer = alloca [4096 x i8], align 8
  %dir = call i32 (ptr, i32, ...) @open(ptr @gb.fd.path, i32 ${closeOnExec})
  %opened = icmp sge i32 %dir, 0
  br i1 %opened, label %read, label %failure
read:
  %count = call i64 (i64, ...) @syscall(i64 %getdents64, i32 %dir, ptr %buffer, i64 4096)
  %more = icmp sgt i64 %count, 0
  br i1 %more, label %record, label %finish
record:
  %offset = phi i64 [ 0, %read ], [ %next, %advance ]
  %base = getelementptr i8, ptr %buffer, i64 %offset
  %name = getelementptr i8, ptr %base, i64 19
  br label %digit
digit:
  %p = phi ptr [ %name, %record ], [ %tail, %digit ]
  %number = phi i32 [ 0, %record ], [ %value, %digit ]
  %byte = load i8, ptr %p
  %char = zext i8 %byte to i32
  %n = sub i32 %char, 48
  %decimal = icmp ult i32 %n, 10
  %shift = mul i32 %number, 10
  %value = add i32 %shift, %n
  %tail = getelementptr i8, ptr %p, i64 1
  br i1 %decimal, label %digit, label %check
check:
  %stdio = icmp ult i32 %number, 3
  br i1 %stdio, label %advance, label %mark
mark:
  %rc = call i32 (i32, i32, ...) @fcntl(i32 %number, i32 2, i32 1)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %advance, label %failure
advance:
  %slot = getelementptr i8, ptr %base, i64 16
  %size = load i16, ptr %slot
  %length = zext i16 %size to i64
  %next = add i64 %offset, %length
  %end = icmp eq i64 %next, %count
  br i1 %end, label %read, label %record
finish:
  call i32 @close(i32 %dir)
  %success = icmp eq i64 %count, 0
  ret i1 %success
failure:
  ret i1 false
}
define internal i32 @gb.launch(ptr %argv, ptr %env, ptr %cwd) {
entry:
  %fds = alloca [2 x i32]
  %mask = alloca [16 x i64]
  %message = alloca i8
  %child = alloca [2 x i32]
  %errno = call ptr @__errno_location()
  %pipe = call i32 @pipe2(ptr %fds, i32 ${closeOnExec})
  %ok = icmp eq i32 %pipe, 0
  br i1 %ok, label %start, label %failure
start:
  %reader = load i32, ptr %fds
  %slot = getelementptr i32, ptr %fds, i32 1
  %writer = load i32, ptr %slot
  %pid = call i32 @fork()
  %forked = icmp eq i32 %pid, 0
  br i1 %forked, label %setup, label %parent
setup:
  call i32 @close(i32 %reader)
  %cloexec = call i64 (i64, ...) @syscall(i64 436, i64 3, i64 4294967295, i64 4)
  %safe = icmp eq i64 %cloexec, 0
  br i1 %safe, label %signals, label %fallback
fallback:
  %isolated = call i1 @gb.cloexec()
  br i1 %isolated, label %signals, label %report
signals:
  store [16 x i64] zeroinitializer, ptr %mask
  %reset = call i32 @sigprocmask(i32 2, ptr %mask, ptr null)
  %clear = icmp eq i32 %reset, 0
  br i1 %clear, label %directory, label %report
directory:
  %inherit = icmp eq ptr %cwd, null
  br i1 %inherit, label %exec, label %change
change:
  %rc = call i32 @chdir(ptr %cwd)
  %changed = icmp eq i32 %rc, 0
  br i1 %changed, label %exec, label %report
exec:
  %path = load ptr, ptr %argv
  call i32 @execve(ptr %path, ptr %argv, ptr %env)
  br label %report
report:
  store i8 1, ptr %message
  %n = call i64 @write(i32 %writer, ptr %message, i64 1)
  %error = icmp slt i64 %n, 0
  %code = load i32, ptr %errno
  %intr = icmp eq i32 %code, 4
  %again = and i1 %error, %intr
  br i1 %again, label %report, label %quit
quit:
  call void @_exit(i32 127)
  unreachable
parent:
  call i32 @close(i32 %writer)
  %created = icmp sgt i32 %pid, 0
  br i1 %created, label %read, label %abort
abort:
  call i32 @close(i32 %reader)
  br label %failure
read:
  %size = call i64 @read(i32 %reader, ptr %message, i64 1)
  %failed = icmp slt i64 %size, 0
  %reason = load i32, ptr %errno
  %interrupted = icmp eq i32 %reason, 4
  %retry = and i1 %failed, %interrupted
  br i1 %retry, label %read, label %close
close:
  call i32 @close(i32 %reader)
  %success = icmp eq i64 %size, 0
  br i1 %success, label %launched, label %cleanup
launched:
  ret i32 %pid
cleanup:
  store i32 %pid, ptr %child
  br i1 %failed, label %stop, label %reap
stop:
  call i32 @kill(i32 %pid, i32 9)
  br label %reap
reap:
  call i32 @gb.wait(ptr %child, i32 0)
  br label %failure
failure:
  ret i32 -3
}`;
}
