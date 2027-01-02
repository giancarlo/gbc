import { darwinChild, darwinLaunch } from './llvm-darwin.js';

export function childRuntime(darwin: boolean) {
	return `declare i32 @waitpid(i32, ptr, i32)
declare i32 @kill(i32, i32)
${darwin ? darwinChild : linuxChild}
define internal void @gb.close.streams(ptr %streams) {
entry:
  br label %next
next:
  %i = phi i32 [ 0, %entry ], [ %inc, %advance ]
  %slot = getelementptr i32, ptr %streams, i32 %i
  %fd = load i32, ptr %slot
  %open = icmp sge i32 %fd, 0
  br i1 %open, label %close, label %advance
close:
  call i32 @close(i32 %fd)
  br label %advance
advance:
  %inc = add i32 %i, 1
  %done = icmp eq i32 %inc, 3
  br i1 %done, label %end, label %next
end:
  ret void
}
define internal void @gb.drop.child(ptr %object) {
  %slot = getelementptr %gb.heap, ptr %object, i32 1
  %streams = getelementptr i32, ptr %slot, i32 4
  call void @gb.close.streams(ptr %streams)
  call void @gb.cleanup.child(ptr %slot, i1 true)
  ret void
}`;
}

const linuxChild = `define internal i32 @gb.wait(ptr %slot, i32 %flags) {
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
declare i64 @syscall(i64, ...)
define internal i32 @gb.watch(ptr %slot) {
  %field = getelementptr i32, ptr %slot, i32 2
  %fd = load i32, ptr %field
  %supported = icmp sge i32 %fd, 0
  br i1 %supported, label %duplicate, label %missing
missing:
  ret i32 %fd
duplicate:
  %copy = call i32 (i32, i32, ...) @fcntl(i32 %fd, i32 1030, i32 3)
  %failed = icmp slt i32 %copy, 0
  %result = select i1 %failed, i32 -3, i32 %copy
  ret i32 %result
}
define internal i32 @gb.send.signal(i32 %fd, i32 %number, i32 %flags) {
  %rc = call i64 (i64, ...) @syscall(i64 424, i32 %fd, i32 %number, ptr null, i32 %flags)
  %ok = icmp eq i64 %rc, 0
  br i1 %ok, label %success, label %failure
success:
  ret i32 0
failure:
  %errno = call ptr @__errno_location()
  %code = load i32, ptr %errno
  switch i32 %code, label %io [ i32 38, label %unsupported i32 22, label %unsupported i32 3, label %gone ]
unsupported:
  ret i32 -1
gone:
  ret i32 -2
io:
  ret i32 -3
}
define internal i32 @gb.signal(ptr %slot, i32 %number, i32 %target) {
  %mode = getelementptr i32, ptr %slot, i32 3
  %managed = load i32, ptr %mode
  %automatic = icmp eq i32 %target, 2
  %group = select i1 %automatic, i32 %managed, i32 %target
  %allowed = icmp sle i32 %group, %managed
  %positive = icmp sgt i32 %number, 0
  %valid = and i1 %allowed, %positive
  br i1 %valid, label %check, label %invalid
invalid:
  ret i32 -4
check:
  %pid = load i32, ptr %slot
  %reaped = icmp eq i32 %pid, 0
  %single = icmp eq i32 %group, 0
  %closed = and i1 %reaped, %single
  br i1 %closed, label %gone, label %handle
gone:
  ret i32 -2
handle:
  %field = getelementptr i32, ptr %slot, i32 2
  %fd = load i32, ptr %field
  %supported = icmp sge i32 %fd, 0
  br i1 %supported, label %send, label %missing
missing:
  ret i32 %fd
send:
  %flags = select i1 %single, i32 0, i32 4
  %rc = call i32 @gb.send.signal(i32 %fd, i32 %number, i32 %flags)
  %ok = icmp eq i32 %rc, 0
  %report = and i1 %automatic, %ok
  %result = select i1 %report, i32 %group, i32 %rc
  ret i32 %result
}
define internal void @gb.cleanup.child(ptr %slot, i1 %terminate) {
entry:
  %pid = load i32, ptr %slot
  %failed = icmp slt i32 %pid, 0
  br i1 %failed, label %done, label %cleanup
cleanup:
  %field = getelementptr i32, ptr %slot, i32 2
  %fd = load i32, ptr %field
  br i1 %terminate, label %signal, label %reap
signal:
  %mode = getelementptr i32, ptr %slot, i32 3
  %managed = load i32, ptr %mode
  %sent = call i32 @gb.signal(ptr %slot, i32 9, i32 %managed)
  %success = icmp eq i32 %sent, 0
  br i1 %success, label %reap, label %check
check:
  %result = call i32 @gb.wait(ptr %slot, i32 1)
  %running = icmp eq i32 %result, -2
  br i1 %running, label %stop, label %release
stop:
  call i32 @kill(i32 %pid, i32 9)
  br label %reap
reap:
  call i32 @gb.wait(ptr %slot, i32 0)
  br label %release
release:
  %open = icmp sge i32 %fd, 0
  br i1 %open, label %close, label %done
close:
  call i32 @close(i32 %fd)
  br label %done
done:
  ret void
}`;

export function launchRuntime(nativePath: string, closeOnExec: number, darwin: boolean) {
	const duplicate = darwin ? 67 : 1030;
	return `${darwin ? 'declare ptr @_NSGetEnviron()' : `@environ = external global ptr
declare i32 @fork()
declare i32 @setsid()
declare i32 @socketpair(i32, i32, i32, ptr)
declare i64 @send(i32, ptr, i64, i32)
declare i32 @sigprocmask(i32, ptr, ptr)
declare i32 @chdir(ptr)
declare i32 @execve(ptr, ptr, ptr)
declare void @_exit(i32) noreturn`}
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
define internal i32 @gb.spawn(ptr %path, ptr %args, i32 %argc, ptr %cwd, i32 %length, ptr %env, i32 %envc, i32 %inherit, i32 %managed, ptr %owner, ptr %routes, ptr %streams) {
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
  ${darwin ? '%environ = call ptr @_NSGetEnviron()' : ''}
  %parent = load ptr, ptr ${darwin ? '%environ' : '@environ'}
  %vars = select i1 %useParent, ptr %parent, ptr %envp
  %where = load ptr, ptr %directory
  %pid = call i32 @gb.route(ptr %argv, ptr %vars, ptr %where, i32 %managed, ptr %owner, ptr %routes, ptr %streams)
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
${darwin ? '' : `@gb.fd.path = private constant [14 x i8] c"/proc/self/fd\\00"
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
declare i32 @dup2(i32, i32)`}
@gb.null = private constant [10 x i8] c"/dev/null\\00"
define internal i32 @gb.stage(i32 %fd) {
  %low = icmp ult i32 %fd, 3
  br i1 %low, label %move, label %keep
move:
  %copy = call i32 (i32, i32, ...) @fcntl(i32 %fd, i32 ${duplicate}, i32 3)
  call i32 @close(i32 %fd)
  ret i32 %copy
keep:
  ret i32 %fd
}
define internal i32 @gb.route.fd(i32 %route, i32 %i, ptr %endpoint) {
entry:
  %input = icmp eq i32 %i, 0
  switch i32 %route, label %redirect [ i32 -1, label %inherit i32 -2, label %pipe i32 -3, label %discard ]
inherit:
  ret i32 -2
discard:
  %mode = select i1 %input, i32 ${closeOnExec}, i32 ${closeOnExec | 1}
  %null = call i32 (ptr, i32, ...) @open(ptr @gb.null, i32 %mode)
  %dev = call i32 @gb.stage(i32 %null)
  ret i32 %dev
redirect:
  %flags = call i32 (i32, i32, ...) @fcntl(i32 %route, i32 3)
  %access = and i32 %flags, 3
  %forbidden = select i1 %input, i32 1, i32 0
  %wrong = icmp eq i32 %access, %forbidden
  %invalid = icmp eq i32 %access, 3
  %bad = or i1 %wrong, %invalid
  br i1 %bad, label %error, label %duplicate
duplicate:
  %copy = call i32 (i32, i32, ...) @fcntl(i32 %route, i32 ${duplicate}, i32 3)
  ret i32 %copy
pipe:
  %fds = alloca [2 x i32]
  %rc = call i32 ${darwin ? '@gb.pipe(ptr %fds)' : `@pipe2(ptr %fds, i32 ${closeOnExec})`}
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %split, label %error
split:
  %slot = getelementptr i32, ptr %fds, i32 1
  %reader = load i32, ptr %fds
  %writer = load i32, ptr %slot
  %local = select i1 %input, i32 %writer, i32 %reader
  %remote = select i1 %input, i32 %reader, i32 %writer
  %parent = call i32 @gb.stage(i32 %local)
  store i32 %parent, ptr %endpoint
  %status = call i32 @gb.nonblocking(i32 %parent)
  %ready = icmp eq i32 %status, 0
  br i1 %ready, label %child, label %abort
abort:
  call i32 @close(i32 %remote)
  br label %error
child:
  %fd = call i32 @gb.stage(i32 %remote)
  ret i32 %fd
error:
  ret i32 -1
}
define internal i32 @gb.route(ptr %argv, ptr %env, ptr %cwd, i32 %managed, ptr %owner, ptr %routes, ptr %streams) {
entry:
  %sources = alloca [3 x i32]
  store [3 x i32] [i32 -1, i32 -1, i32 -1], ptr %sources
  br label %next
next:
  %i = phi i32 [ 0, %entry ], [ %inc, %advance ]
  %slot = getelementptr i32, ptr %routes, i32 %i
  %route = load i32, ptr %slot
  %endpoint = getelementptr i32, ptr %streams, i32 %i
  %fd = call i32 @gb.route.fd(i32 %route, i32 %i, ptr %endpoint)
  %source = getelementptr i32, ptr %sources, i32 %i
  store i32 %fd, ptr %source
  %failed = icmp eq i32 %fd, -1
  br i1 %failed, label %cleanup, label %advance
advance:
  %inc = add i32 %i, 1
  %done = icmp eq i32 %inc, 3
  br i1 %done, label %launch, label %next
launch:
  %pid = call i32 @gb.launch(ptr %argv, ptr %env, ptr %cwd, i32 %managed, ptr %owner, ptr %sources)
  br label %cleanup
cleanup:
  %result = phi i32 [ -3, %next ], [ %pid, %launch ]
  call void @gb.close.streams(ptr %sources)
  ret i32 %result
}
${darwin ? darwinLaunch : `define internal i32 @gb.launch(ptr %argv, ptr %env, ptr %cwd, i32 %managed, ptr %owner, ptr %sources) {
entry:
  %fds = alloca [2 x i32]
  %mask = alloca [16 x i64]
  %message = alloca i8
  %errno = call ptr @__errno_location()
  %group = icmp ne i32 %managed, 0
  br i1 %group, label %managedSetup, label %ordinarySetup
ordinarySetup:
  %errors = call i32 @pipe2(ptr %fds, i32 ${closeOnExec})
  br label %channel
managedSetup:
  %duplex = call i32 @socketpair(i32 1, i32 ${closeOnExec | 1}, i32 0, ptr %fds)
  br label %channel
channel:
  %pipe = phi i32 [ %errors, %ordinarySetup ], [ %duplex, %managedSetup ]
  %ok = icmp eq i32 %pipe, 0
  br i1 %ok, label %start, label %failure
start:
  %reader = load i32, ptr %fds
  %slot = getelementptr i32, ptr %fds, i32 1
  %raw = load i32, ptr %slot
  %writer = call i32 @gb.stage(i32 %raw)
  %valid = icmp sge i32 %writer, 0
  br i1 %valid, label %spawn, label %abort
spawn:
  %pid = call i32 @fork()
  %forked = icmp eq i32 %pid, 0
  br i1 %forked, label %setup, label %parent
setup:
  call i32 @close(i32 %reader)
  br i1 %group, label %gate, label %descriptors
gate:
  %permission = call i64 @read(i32 %writer, ptr %message, i64 1)
  %denied = icmp slt i64 %permission, 0
  %why = load i32, ptr %errno
  %eintr = icmp eq i32 %why, 4
  %resume = and i1 %denied, %eintr
  br i1 %resume, label %gate, label %admit
admit:
  %granted = icmp eq i64 %permission, 1
  br i1 %granted, label %session, label %refused
refused:
  br i1 %denied, label %report, label %quit
session:
  %sid = call i32 @setsid()
  %createdSession = icmp sgt i32 %sid, 0
  br i1 %createdSession, label %descriptors, label %report
descriptors:
  br label %install
install:
  %i = phi i32 [ 0, %descriptors ], [ %inc, %advance ]
  %source = getelementptr i32, ptr %sources, i32 %i
  %sourceFd = load i32, ptr %source
  %skip = icmp slt i32 %sourceFd, 0
  br i1 %skip, label %advance, label %redirect
redirect:
  %dup = call i32 @dup2(i32 %sourceFd, i32 %i)
  %installed = icmp eq i32 %dup, %i
  br i1 %installed, label %advance, label %report
advance:
  %inc = add i32 %i, 1
  %done = icmp eq i32 %inc, 3
  br i1 %done, label %isolate, label %install
isolate:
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
  br i1 %created, label %identity, label %abort
identity:
  %opened = call i64 (i64, ...) @syscall(i64 434, i32 %pid, i32 0)
  %fd = trunc i64 %opened to i32
  %available = icmp sge i32 %fd, 0
  %cause = load i32, ptr %errno
  %missing = icmp eq i32 %cause, 38
  %errorCode = select i1 %missing, i32 -1, i32 -3
  %descriptor = select i1 %available, i32 %fd, i32 %errorCode
  store i32 %pid, ptr %owner
  %field = getelementptr i32, ptr %owner, i32 2
  store i32 %descriptor, ptr %field
  %mode = getelementptr i32, ptr %owner, i32 3
  store i32 %managed, ptr %mode
  br i1 %group, label %require, label %read
require:
  br i1 %available, label %probe, label %reject
probe:
  %test = call i32 @gb.send.signal(i32 %fd, i32 0, i32 4)
  %supported = icmp eq i32 %test, -2
  br i1 %supported, label %permit, label %reject
reject:
  %reasonCode = phi i32 [ %errorCode, %require ], [ %test, %probe ]
  %unsupported = icmp eq i32 %reasonCode, -1
  %failureCode = select i1 %unsupported, i32 -1, i32 -3
  br label %deny
permit:
  store i8 1, ptr %message
  %sent = call i64 @send(i32 %reader, ptr %message, i64 1, i32 16384)
  %sendFailed = icmp slt i64 %sent, 0
  %sendError = load i32, ptr %errno
  %signal = icmp eq i32 %sendError, 4
  %retrySend = and i1 %sendFailed, %signal
  br i1 %retrySend, label %permit, label %sentGate
sentGate:
  %allowed = icmp eq i64 %sent, 1
  br i1 %allowed, label %read, label %deny
deny:
  %denial = phi i32 [ %failureCode, %reject ], [ -3, %sentGate ]
  call i32 @close(i32 %reader)
  br label %cleanup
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
  %rcError = phi i32 [ -3, %close ], [ %denial, %deny ]
  %mustStop = phi i1 [ %failed, %close ], [ false, %deny ]
  call void @gb.cleanup.child(ptr %owner, i1 %mustStop)
  ret i32 %rcError
failure:
  ret i32 -3
}`}`;
}
