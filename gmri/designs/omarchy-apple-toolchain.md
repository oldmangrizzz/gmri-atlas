# Omarchy toolchain for the iOS and watchOS apps (plan; not built this round)

GEV’s phone and watch apps — build, sign, and deploy — are done on
**Omarchy** (Arch-based Linux, Apple Silicon or x86_64). No Xcode app, no
Mac in the loop. The SDK bytes come from Apple’s public `Xcode.xip`
archive, which is how Apple ships the iPhoneOS and WatchOS SDKs; that
download is not a fallback to developing in Xcode.

## Toolchain (exact pieces)

Install from the Omarchy menu: **Install → Development → iOS (Swift +
xtool)**, or `omarchy-install-dev-env ios`. That is
[joshuaswarren/omarchy-apple-dev](https://github.com/joshuaswarren/omarchy-apple-dev).

| Piece | Version / pin (as documented there, late 2026) | Role |
|---|---|---|
| Host | Omarchy or other Arch; also verified on Ubuntu 24.04 and Fedora 44 | Build machine |
| Swift | 6.4.1 (`swift-bin` from AUR). Put the toolchain’s own `clang` first on `PATH` | Compile Swift / SwiftUI |
| xtool | Built from source by the installer: upstream main plus the omarchy fork pin (`omarchy-main-pin`, `7cc56c3`) | Build, sign, install, Apple Developer Services |
| iPhoneOS / WatchOS SDKs | From **Xcode 27.0** `.xip` (must match Swift 6.4). `XCODE_XIP=~/Downloads/Xcode_27.0.xip ~/.local/share/omarchy-apple-dev/install-toolchain.sh`. Then `swift sdk list` shows `darwin`. Full mode, not the experimental “no xip” subset — WatchKit and AVAudioEngine are in the real SDK | Headers, libs, Swift stdlib for the devices |
| pymobiledevice3 + `cryptography` ≥ 42 | Installer venv | USB / developer-disk talks |
| usbmuxd, libimobiledevice, openssl, zip, base-devel, git | Distro packages | Device mux and packaging |
| LLDB | Bundled with `swift-bin` | On-device debug loop |
| ship.sh, tools/asc.py | omarchy-apple-dev | `.ipa`, TestFlight / App Store Connect (paid account) |
| Watch install | WatchBridge on Linux (usbmuxd + WebKitGTK + Secret Service): developer-mode prep on the Watch, then install an IPA that contains the iPhone host and `Watch/*.app` | https://github.com/AdminZachary/WatchBridge |
| Cable-free iOS 27 deploys | omarchy-apple-dev `docs/OVER-TAILNET.md` | Optional, after first USB pair |

Login: `xtool setup`. A free Apple ID is enough for device installs
(password mode). A paid Developer Program account and an App Store Connect
API key are used for TestFlight and the App Store (`ship.sh --upload`).

## App layout

One SwiftPM / xtool package:
- **iOS host** — relay to GEV, media playback to ELEHEAR Beyond (A2DP),
  optional phone mic as a second array channel, WatchConnectivity.
- **watchOS companion** — main mic / speaker / haptics, buffers to the
  phone. Built with the WatchOS SDK from the same `.xip`, signed with
  xtool, packed as `Watch/*.app` inside the iOS IPA, installed with
  WatchBridge after developer mode is enabled on the Watch.

Day-to-day:

```
omarchy-install-dev-env ios          # once
XCODE_XIP=…/Xcode_27.0.xip ~/.local/share/omarchy-apple-dev/install-toolchain.sh
swift sdk list                       # expect darwin (iPhoneOS + WatchOS)
xtool setup                          # Apple ID or API key
xtool dev build                      # iOS host
xtool dev build --triple arm64-apple-watchos
# pack host + Watch/*.app, sign, install over USB
```

Use **full** SDK mode. The experimental no-xip mode is a short SwiftUI
subset and is not the path for WatchKit audio.

## Why this is written down now
The watch is the planned main I/O; the phone is the relay. Documenting the
Omarchy toolchain here is so the current web voice path stays a client of
the same loop, and so the first native cut does not depend on a Mac.
