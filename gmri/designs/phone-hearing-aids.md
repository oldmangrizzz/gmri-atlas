# Phone voice path with ELEHEAR Beyond (design, plus what was built)

Grizz’s hearing aids are OTC ELEHEAR Beyond, connected over Bluetooth to
his **phone**, not to a desktop. Spoken output and the command mic have to
work through the phone (mobile browser / PWA now; native iOS + watch later).

## Specs used (cited; nothing invented)

| Item                               | What the source says                                                                                     | Source                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Model                              | ELEHEAR Beyond, OTC, RIC                                                                                 | elehear.com/pages/beyond-product                                           |
| Bluetooth                          | 5.3, music streaming and phone calls, iOS and Android                                                    | same; FAQ at elehear.com/pages/faq                                         |
| Mics on the aid                    | 2 microphones per hearing aid                                                                            | product page                                                               |
| Radio                              | BLE and Bluetooth Classic                                                                                | FCC ID 2BF4W-RIC03, report EED32Q80139503, 13 Jun 2024                     |
| Media to the aids                  | A2DP                                                                                                     | HearingTracker hardware table for Beyond                                   |
| Hands-free calls                   | HFP                                                                                                      | same                                                                       |
| MFi / ASHA / LE Audio / Auracast   | Not listed for this model                                                                                | HearingTracker Beyond comparisons; do not use Beyond 2 Pro’s Auracast list |
| Pairing                            | Phone Bluetooth settings, name “ELEHEAR Beyond”; one device at a time                                    | ELEHEAR FAQ                                                                |
| iPhone call routing                | Settings → Accessibility → Touch → Call Audio Routing → Bluetooth Headset; or Audio on the in-call sheet | ELEHEAR FAQ                                                                |
| App                                | ELEHEAR app, iOS 14+ / Android 6+ (Android 11+ recommended)                                              | ELEHEAR FAQ; App Store id6446886717                                        |
| Remote Sound Capture / Translation | Phone microphone → aids; noticeable delay; not Live Listen                                               | App Store listing; HearingTracker lab review, 11 Feb 2025                  |
| Latency in ms                      | Not published for Beyond                                                                                 | —                                                                          |
| Accessory mics / TV streamer       | Not supported; phone can be used as a remote mic in the app                                              | HearingTracker; ELEHEAR FAQ (Remote Sound Capture)                         |

## How GEV should use the phone today

```
operator speaks → iPhone mic (Safari / PWA or, later, the iOS app)
  → GEV ASR (Voz) → read-back text
  → Piper TTS WAV played as media on the phone
  → iOS routes media to the paired Beyond aids (A2DP), if they are the
    phone’s audio output and the session is not stuck in a call mode
```

- **Mic:** the phone microphone. The aids’ mics are not exposed as raw
  channels to a web app (see speaker-verification.md).
- **TTS:** play after the mic is released, as a media `Audio` element
  (`playsInline`). Then reset `navigator.audioSession` to `playback` /
  `auto` so iOS can leave HFP. Keep the mic open during TTS and you are
  likely to get call-quality (HFP) playback, or the speaker (WebKit 282939).
- **Listen** is push-to-talk: one utterance, then the read-back, then
  listen again. Always-on capture fights Bluetooth routing and iOS
  background-tab limits.
- **HTTPS** (or localhost) is required for `getUserMedia`. The existing
  GEV web app already has a PWA manifest and `apple-mobile-web-app-capable`.
- **iOS limits:** no background always-listen in Safari; autoplay needs a
  gesture (the Listen button); getUserMedia device selection is unreliable;
  a home-screen PWA still is not a native audio session.

## Later (not built): watch as the main I/O, phone as the relay

```
Watch (mic, speaker, haptics)
  → iPhone app (relay, ELEHEAR output, optional phone mic as a second channel)
    → GEV (ASR / routing / TTS)
    → iPhone plays TTS to Beyond (A2DP)
    → Watch may also speak a short prompt and tap a haptic for confirm
```

The current loop already takes audio or text in and speak() out, so a watch
app can sit in front without changing the grammar or the router. Build that
app on Omarchy (`omarchy-apple-toolchain.md`). The watch model is not chosen
yet.

## Built on this box (phone / PWA)

The Atlas voice loop follows the path above, on mobile web / PWA (native
iOS + watch remains later):

- Open `/?gmri=atlas&gmri_voice=local`, or add the Atlas PWA to the home
  screen (`public/gmri-atlas.webmanifest`, `display: standalone`, same
  start URL). Atlas mode swaps the page manifest to that file.
- **Listen** is the user gesture: it unlocks playback, then captures one
  utterance on the **phone microphone**. The mic is released before TTS so
  iOS can play the reply as media (`Audio` + `playsInline`, audio session
  reset to `playback` / `auto`) and route it over **A2DP** to paired
  ELEHEAR Beyond aids.
- After the read-back (or the area briefing) finishes, listening starts
  again. The wake word is **Hey Atlas**.
- HTTPS (or localhost) is still required for `getUserMedia`. Listen is
  larger on a coarse pointer, and the voice bar respects safe-area insets.

This does not use the aids’ own microphones, and it does not keep the mic
open during TTS.
