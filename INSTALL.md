# Install T3 Panels from source on Windows

T3 Panels is an unofficial personal fork of T3 Code. Local builds are unsigned,
there is no support, and the fork does not install upstream updates.

## Build the installer

Install Git and [Vite+](https://viteplus.dev/guide/). Vite+ uses the Node and pnpm
versions pinned in `package.json`. For the Windows installer, also install
Python 3, Rust (via rustup), and Visual Studio Build Tools with Desktop
development with C++, a Windows SDK, MSVC, and the matching Spectre-mitigated
libraries. For x64 Windows, add the Rust target and run the repository scripts
from the root of your clone:

```powershell
rustup target add x86_64-pc-windows-msvc
vp i
vp run dist:desktop:win:x64
```

On Windows ARM64, use `aarch64-pc-windows-msvc` and
`vp run dist:desktop:win:arm64` with matching build tools. The NSIS installer is
written to `release/`. Run the installer, then open **T3 Panels** from the Start
menu. Windows may identify the installer as unsigned. To use an agent, install
and sign in to its CLI separately.

## Check the profile before the first launch

Check `T3CODE_HOME` before launching the app or running its backup tools. Leave
it unset, or point it at a fresh folder dedicated to this fork. Never point it
at an existing T3 Code profile. Clear any inherited Windows user or system
setting before launching from the Start menu. For a PowerShell session, clear it
with `Remove-Item Env:T3CODE_HOME -ErrorAction SilentlyContinue`.

With the variable unset, the packaged fork uses
`%USERPROFILE%\.t3-panels\userdata` for app state and
`%APPDATA%\t3-panels` for the Electron profile. After the first launch, check
that these directories were created and that the app starts with fresh history.
If you set a dedicated `T3CODE_HOME`, check for `userdata` in that folder instead.

## Taskboard prompt links

Long-note fetching is off by default. New-chat links still open an unsent draft
with their built-in fallback prompt. If you run a compatible local taskboard
and want to load its full notes, set `T3PANELS_TASKBOARD_PROMPT_REF=1` in the
environment that launches T3 Panels and restart the app. Only the fixed
loopback endpoint is contacted, and redirects are refused.
