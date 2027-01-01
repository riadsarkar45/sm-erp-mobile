# SM ERP Mobile Voice Calling

## Features
- One-to-one and group audio calls (up to 8 total participants in the current peer-to-peer mesh implementation).
- Every invitee can independently accept or reject.
- The host can add employees while a call is active.
- Mute/unmute and a background-noise-reduction control.
- JWT-authenticated Socket.IO signaling and WebRTC audio media.

## Native build requirement
This feature uses `react-native-webrtc`; it does not run in Expo Go. Build and install a development client or standalone native build. Expo SDK 57's recommended development-client package is `~57.0.22`.

After pulling this branch:
```bash
npm install
npx expo install --check
npx expo-doctor
npx expo run:android
```
For EAS, use the existing `development` profile:
```bash
npx eas-cli build --profile development --platform android
```

The dependency manifest is updated in this branch. Run `npm install` to regenerate `package-lock.json` before relying on `npm ci` or a lockfile-enforced CI build.

## Signaling events
- `voice:register`, `voice:config`
- `voice:call:start` with `participantUserIds` (legacy `toUserId` remains supported)
- `voice:call:incoming`
- `voice:call:accept`, `voice:call:decline`
- `voice:call:invite` with `userIds`
- `voice:call:participant-joined`, `voice:call:participant-left`, `voice:call:participants-updated`
- `voice:call:signal` with `toUserId`
- `voice:call:end`, `voice:call:ended`

## Network requirements
STUN is configured by default. For reliable calls across restrictive NATs and mobile networks, configure TURN on the backend:
- `TURN_SERVER_URL` (comma-separated `turn:` / `turns:` URLs)
- `TURN_SHARED_SECRET` (coturn REST shared secret)
- `TURN_CREDENTIAL_TTL_SECONDS` (optional; defaults to 3600)

Do not expose the TURN shared secret to clients. The backend issues short-lived credentials.

## Background incoming calls — no third-party push provider
Firebase, Expo Push, OneSignal, and other hosted push providers are not part of the requested design and are not dependencies in this branch. The current implementation does not yet provide incoming-call alerts when the app is backgrounded or closed.

For a self-hosted Android-only background strategy, a native Android foreground service can maintain an authenticated connection to the SM ERP backend and display an incoming-call notification using Android notification APIs. This requires native Kotlin integration, a persistent notification, battery-optimization guidance, and device/OEM testing. It is not guaranteed after the user force-stops the app, and Android may restrict background execution.

On iOS, a normal app-owned Socket.IO connection cannot reliably wake a terminated app for an incoming call. Without Apple's VoIP push infrastructure (PushKit/APNs) there is no equivalent self-hosted socket-only solution. Therefore, do not promise background/terminated incoming-call popups on iOS under the no-third-party-push constraint.

## Current limitations / production gates
- The current group topology is peer-to-peer mesh, not an SFU. The backend caps calls at 8 participants; test CPU, battery, uplink and packet loss on real devices before increasing that cap.
- Call state is held in backend process memory. A server restart or moving calls between multiple backend instances drops active calls. A Redis-backed call coordinator / Socket.IO adapter is required before horizontal scaling.
- Incoming calls currently appear while the app is connected and this screen is mounted. Background wake-up / VoIP push, Android ConnectionService, iOS CallKit, and call history are not implemented.
- Noise suppression is requested from native WebRTC audio constraints. Whether it can be toggled live depends on the native WebRTC build and device; the UI reports unsupported runtime toggling rather than claiming success.
- TURN credentials and a real TURN relay must be configured and tested; STUN alone cannot guarantee connectivity on carrier-grade NATs.
