# Near & Now — Delivery Partner app

Expo (SDK 54) / React Native app for Near & Now riders: go online, receive
order offers, pick up from stores, collect cash or UPI at the door, and get
paid. Android is the primary target; iOS builds from the same config.

## Setup

```bash
npm ci
cp .env.example .env     # fill in the EXPO_PUBLIC_* values
npm start                # Expo dev server (push notifications need a dev build, not Expo Go)
```

Only `EXPO_PUBLIC_*` variables are read. Everything with that prefix is baked
into the app bundle, so never put a secret there.

| Variable | Purpose |
|---|---|
| `EXPO_PUBLIC_API_BASE_URL` | Backend base URL |
| `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Realtime subscriptions and signed-URL photo uploads |
| `EXPO_PUBLIC_GOOGLE_MAPS_API_KEY` | Native maps |
| `EXPO_PUBLIC_SENTRY_DSN` | Optional. Crash reporting is off when unset |
| `EXPO_PUBLIC_ENV` | Optional. `preview` marks a tester build (Sentry environment). Release builds set it themselves (see Building) |

Without the Supabase values the app still starts and runs on polling alone;
live updates and profile-photo uploads are off.

## Checks

```bash
npm run check            # typecheck + lint + unit checks (what CI runs)
npm run typecheck
npm run lint
npm test
```

## Project layout

| Path | What lives there |
|---|---|
| `app/` | Expo Router screens. `(tabs)/` is the signed-in shell (home, orders, earnings, profile); `delivery/[orderId]` is the live delivery flow |
| `components/` | Shared UI: COD collection box, error boundary, permission modal, banners |
| `lib/` | Non-UI logic: session gate, order polling, background location task, Supabase client, logout, paging, geo helpers |
| `constants/` | `api.ts` (fetch wrapper), `config.ts` (env), `theme.ts` |
| `session.ts` | Session storage. Auth token lives in SecureStore, everything else in AsyncStorage |
| `plugins/` | Expo config plugins for release signing, ABI splits, tablet manifest |
| `scripts/` | Local Android build helpers and the plain-Node checks (`check-*.mjs`, run by `npm test`) |

## How the important bits work

**Auth.** Phone + OTP via the backend. The returned token is stored in
SecureStore and sent as a Bearer header by `apiFetch`. A 401 on an
authenticated request clears the session and routes to `/phone`.

**Verification gate.** `lib/useRiderVerificationGate.ts` polls the profile and
documents and redirects unverified riders to the onboarding screens. It never
redirects on a failed network check; the tabs layout shows a retry state
instead.

**API client.** `constants/api.ts` retries GETs on 5xx/network errors and never
auto-retries mutations. Every request has a 15 s timeout.

**Location.** Home runs a foreground GPS watcher while online. A TaskManager
background task (registered at app start in `lib/backgroundLocationTask.ts`)
keeps tracking alive when the app is backgrounded or killed while online,
which is intended: an active delivery must stay visible to the customer until
it is submitted. The task is stopped on go-offline, logout, session expiry,
and on a cold start with no session.

**Background location disclosure (Google Play).** Play's User Data policy
requires an in-app disclosure directly before the system's "Allow all the
time" request. That is `components/LocationPermissionModal.tsx`, and
`requestBackgroundPermissionsAsync` is called from exactly one place: its
"Allow location access" button (`handleLocationModalAllow` in Home). Do not
call it anywhere else, and keep the wording rules listed in that file. "Not
now" or the back button is a refusal; a banner on Home reopens the disclosure
later. The Play Console location declaration also needs a short video showing
the disclosure followed by the system prompt.

**Order alerts.** The order sound is `assets/sounds/order_chime.mp3`. The
notification channel refers to it by the name `order_chime`, so replacing the
sound means replacing that file and keeping the name
(`lib/orderAlertChannel.ts`). `plugins/withKeepNotificationSound.js` stops
release resource shrinking from emptying it. `lib/orderRing.ts` repeats the
sound with vibration while a request is waiting on Home, until the rider
accepts or ignores it or the request goes away. With the app closed or
swiped away only the push rings, once per push: repeating there needs the
server to resend the push while the request is unanswered.

**Realtime.** One shared Supabase client (`lib/supabase.ts`). The backend mints
a narrow Supabase Auth session at login that `lib/riderRealtimeAuth.ts` restores
so Realtime RLS can evaluate `auth.uid()`. Realtime is best-effort; every screen
also polls.

**Support contacts.** `lib/supportContacts.ts` loads admin phone numbers from
`GET /delivery-partner/support-contacts` (`{ contacts: [{ name, phone }] }`)
and falls back to the list in `constants/config.ts`.

## Developer tools

Testing and support aids. **Every build carries them, production included**
(`DEV_TOOLS_IN_BUILD` in `lib/devToolsRules.ts`), so support can diagnose a
rider's Play install without a separate build.

They start locked on every phone. Tap the build number seven times — at the
bottom of the Profile tab, or at the bottom of the login screen — then enter
the developer tools password, and a **Developer tools** entry appears next to
it. The password is not written in this repository (only its salted hash, in
`lib/devToolsRules.ts`); ask the team for it. Five wrong passwords in a row
lock the prompt for a minute, also across restarts. The switch at the bottom of
the tools screen locks them again (and removes a running demo order).

The unlocked state is per phone (AsyncStorage `dev_tools_enabled_v2`; an old
preview build's v1 flag is ignored). The screens (`/dev-tools`, `/dev-log`)
render nothing and leave while locked, also when opened by deep link
(`nearandnow-delivery://dev-tools`), and the demo login and demo orders work
only while unlocked.

| Tool | What it does |
|---|---|
| This build / Login | Version, build number, environment, backend, which keys are present, who is signed in |
| Functional checks | Runs every check in `lib/diagnostics.ts` and lists pass / look at / failed: connection, backend, each endpoint the tabs read, Realtime, location permission and GPS, the background task, notification permission, channel and push token. Read-only |
| Demo order | A pretend delivery (`lib/demoDelivery.ts`) that runs through the real screens: offer on Home, accept, two pickups (code `1234`, then a store that confirms by itself), delivery OTP `4321`, payment, Mark Delivered. Scenarios: COD paid by UPI QR, COD in cash (QR expires), prepaid, and an offer another rider takes first. Three wrong codes show the retry countdown; cancelling after accepting shows the "order was cancelled" path. Go online on Home to see the offer |
| Test notification | A local notification on the order-alert channel with the order sound. The demo order rings the repeating order ring on Home |
| App health | Last answer of the offers and active-order polls, last push the app saw, last failure, request counts, notification and location permission, location sharing service, ringing now. Read from memory once a second while open; no requests |
| Fix a stuck app | Ping server (`/health`), refresh offers and orders, stop ringing and clear alerts, reset location sharing, re-register for pushes, clear cached data. Each runs only when tapped and is noted in the activity log |
| Activity log | View (`/dev-log`, filter by kind), share, report a problem |
| Crash handling | Throws during render to show the crash screen and its Retry; sends a test report when Sentry is on |
| Saved demo login | Stores the current real login so the login screen can restore it without another OTP SMS |

The demo order is plugged into `apiFetch` (`setApiInterceptor` in
`constants/api.ts`): requests for a demo id are answered on the phone and never
sent, and the demo offer / active order are added to the real lists. It refuses
to start while a real delivery is in progress, and real active orders are always
listed first. `npm test` covers the rules and the whole demo flow
(`scripts/check-dev-tools.mjs`).

### Activity log, problem reports and crash reports

- **Activity log** (`lib/diagnosticsLog.ts`, rules in `lib/diagnosticsRules.ts`):
  the last 300 short lines, kept on the phone only (AsyncStorage
  `diagnostics_log_v1`, saved at most every 20 s and when the app goes to the
  background). A successful GET or location send is only counted; failures,
  slow requests (3 s or more) and other changes (accept, go online, mark
  delivered…) are logged, with the route templated (no ids, numbers or
  queries). Also: pushes received and tapped, the order ring, location sharing
  start/stop and whether its service really started, push registration,
  errors. Never: tokens, request bodies (so no OTPs, pickup codes or amounts),
  phone numbers, names, addresses or coordinates.
- **Report a problem** (Profile, developer tools): one Sentry event with the
  log attached, at most one per 2 minutes. Without Sentry (no DSN, or a dev
  client) the text opens in the share sheet instead.
- **Automatic crash report**: after a fatal JS error, the "Something went
  wrong" screen or a native crash Sentry saw, the next start sends a report
  to Sentry 4 s after launch, without asking, and shows a short banner. At
  most 3 a day per phone.

Unlike the shopkeeper app, rider reports do not appear in the admin panel's
support inbox: the backend has no delivery-partner route for support
messages yet (only `POST /store-owner/support-messages`).

## Building

Play releases go through EAS; `eas.json` uses remote version codes with
auto-increment, so the `versionCode` in `app.config.js` only affects local
builds.

```bash
npm run prebuild:android
npm run build:apk                     # production APK (or build:aab for Play)
npm run build:apk -- --env=preview    # tester APK (Sentry environment "preview")
```

A local release is a production build unless `--env=preview` is passed, whatever
`EXPO_PUBLIC_ENV` the `.env` holds. On EAS, the `preview` profile builds the
tester APK and `production` builds the Play bundle.

Local release builds refuse to run without `credentials/release.keystore` and
`credentials/keystore.properties` (both gitignored). Set
`ALLOW_DEBUG_SIGNING=1` for a throwaway debug-signed build. Override the local
version code with `ANDROID_VERSION_CODE=<n>`.

Push notifications on Android need `google-services.json` from the Firebase
console in the repo root (gitignored), or the `GOOGLE_SERVICES_JSON` file
environment variable on EAS.

## Crash reporting

Set `EXPO_PUBLIC_SENTRY_DSN` to enable Sentry. Uncaught JS errors, native
crashes and errors caught by the `ErrorBoundary` are reported. For readable
production stack traces add the `@sentry/react-native/expo` config plugin with
your org and project and provide `SENTRY_AUTH_TOKEN` on the build machine.
