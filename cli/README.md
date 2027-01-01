# @cxl/gbc 
	
[![npm version](https://badge.fury.io/js/%40cxl%2Fgbc.svg)](https://badge.fury.io/js/%40cxl%2Fgbc)

GB Language CLI

## Project Details

-   Branch Version: [0.4.0](https://npmjs.com/package/@cxl/gbc/v/0.4.0)
-   License: GPL-3.0
-   Documentation: [Link](https://github.com/giancarlo/@cxl/gbc)
-   Report Issues: [Github](https://github.com/giancarlo/gbc/issues)

## Installation

	npm install @cxl/gbc

## Usage

	gbc run main.gb        # compile and run
	gbc run app.wasm       # run a built .wasm
	gbc build main.gb      # build one .wasm (with `main` runnable, else host exports)
	gbc build --native main.gb --outdir ./bin
	gbc library lib.gb     # bundle a library into lib.gbm
	gbc test file.gb       # run #test blocks
	gbc file.gb            # type-check only

Native builds target the host architecture on Linux or macOS (ARM64/x86-64).
They require `opt` and `llc` on `PATH`, plus `cc` on Linux or the macOS SDK
and compiler driver available through `xcrun`. Only empty `main` blocks and
Int32 literal output are currently supported; cross-compilation is not supported.

Modules: `@.file.path` imports a local module (relative to the importing
file); `@name` imports a library through the entry's `#importmap { @name =
'<path>'; }`. `(a, b) = @…` destructures exports by name; `m = @…` binds a
namespace. `run` requires `main`; libraries must not declare one. Exit code
is non-zero on compile errors, a runtime trap, or any failed assertion.

### Coordinating file updates

On native Linux (x86-64 and ARM64), `@fs.tryLock(path)` opens or creates a
lock file without truncating it and tries to take an exclusive advisory lock.
All writers must use the same stable lock file. Never delete or replace it,
even after releasing the lock. Use a separate path for data that may be replaced.

Keep the returned owned `NativeHandle` alive across the entire read, modify
and write sequence. Call `close(h)` when finished; dropping the last owner or
exiting the process also releases the lock. Locking does not make writes atomic
or prevent access by programs that ignore the lock.

`Busy` means another holder prevented acquisition; skip the write and retry
later. Only lock contention is nonblocking, not filesystem I/O. An embedded
NUL returns `InvalidRange`, handle allocation failure returns `OutOfMemory`,
and other file or lock failures return `IoError`. Wasm, macOS and native tests return
`Unsupported`.

### Concurrent loopback example

From a repository checkout with npm dependencies installed on Linux x86-64
or ARM64, put `opt`, `llc` and `cc` on PATH. Build the packaged CLI and run
the GB service in its own empty directory (it **overwrites** `data`):

```sh
for pkg in sdk compiler cli; do npm run build package --prefix "$PWD/$pkg" || exit 1; done
bin="$PWD/dist/cli/package/index.js"
dir=$(mktemp -d)
cp cli/service.gb "$dir/"
cd "$dir"
node "$bin" build --native service.gb
./service
```

The first line is `PORT:10`. From another terminal, substitute that port
for 12345 below. Each connection sends one byte, receives a one-byte status
and closes. Stop the server with Ctrl-C.

```sh
node -e "require('node:net').connect(12345,'127.0.0.1').on('data', b => console.log(b.toString())).end('x')"
```

`K` means the service wrote exactly that byte, `B` means another process
holds `data.lock` (retry on a new connection), and `E` means a file or lock
error. A lost reply does not imply the write failed. Keep the lock file
stable across restarts. File I/O and diagnostic output are synchronous;
use a local directory and drain stdout. This is not an atomic store.

The two digits after each event are live operations and reserved client
bytes. The listener stays active. Two clients may wait indefinitely;
an extra slot lets the loop cancel a third client without reading it
(`43`, then `cancel:32` if both others stay idle). Disconnects release
slots. Wasm and macOS report `Unsupported`.

To repeat the contention, recovery and 100-cycle cleanup checks, run
`npm test --prefix "$PWD/cli"` from the repository root. The Linux test
uses Node clients, the system `flock` command and `/proc`; the service
executable itself requires none of these.

## CLI test coverage

From the repository root, run `npm run build --prefix cli -- test --grep ''`
to generate the stock runner’s full coverage and JSON/HTML reports in
`dist/cli`. This mode retains its 60-second suite limit.
