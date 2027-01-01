# Fuzzing

Feeds malformed files to the `unityfs` and `unrealfs` parsers and reports panics, hangs and allocations over 512 MiB.
Seeds are built in code (`src/seeds.rs`). Do not add real game assets.

| Target | Parser |
| --- | --- |
| `unity_bundle` | `BundleFile` (UnityFS, UnityRaw) |
| `unity_serialized` | `SerializedFile` and type tree objects |
| `unreal_pak` | `PakFile` |
| `unreal_iostore` | `IoStore` (`.utoc`, `.ucas`) |
| `unreal_usmap` | `Mappings` |

## Running

Run from the repository root. Needs `rustup toolchain install nightly --profile minimal` and `cargo install cargo-fuzz`.

```bash
cargo run --manifest-path fuzz/Cargo.toml --example seeds
cargo +nightly fuzz run unity_bundle -- -max_total_time=60 -timeout=10 -max_len=16384
```

On Windows, set these first (PowerShell). The `PATH` entry is the folder of the Visual Studio tools that contains `clang_rt.asan_dynamic-x86_64.dll`.

```powershell
$env:RUSTFLAGS = "-Clink-arg=/FORCE:UNRESOLVED"
$env:PATH = "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\<version>\bin\Hostx64\x64;$env:PATH"
```

On Windows a panic ends the process before the input is saved, so only the message is available. Timeouts are saved. The workflow runs on Linux and saves both.

The `Fuzz` workflow runs every target for 5 minutes once a week and uploads crashing inputs as `fuzz-artifacts`.

## When something is found

1. Reproduce it: `cargo +nightly fuzz run <target> fuzz/artifacts/<target>/<file>`
2. Shrink it: `cargo +nightly fuzz tmin <target> fuzz/artifacts/<target>/<file>`
3. Fix the parser in its own repository ([unityfs](https://github.com/lmmtrr/unityfs) or [unrealfs](https://github.com/lmmtrr/unrealfs)) and add a small `#[test]` next to it that builds the same input in code.
