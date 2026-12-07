# Fall Split — Android & iOS Mobile Build and Release Guide

## 1. Local Development & APK Commands (Windows)

Tooling prerequisites (configured in user environment via `JAVA_HOME` and `ANDROID_HOME`):
- **Node.js `>= 24.0.0`** (verified with `v24.22.3`)
- **JDK 21** (Eclipse Temurin 21, configured in `JAVA_HOME`)
- **Android SDK** (`platforms;android-37.0`, `build-tools;37.0.0`, `platform-tools`)

Common commands:
```bash
# 1. Build web assets cleanly for Capacitor (bakes VITE_APP_URL=https://fall-split.vercel.app & disables SW)
npm run cap:sync

# 2. Compile a local Android debug APK
cd android
./gradlew assembleDebug

# APK output:
# android/app/build/outputs/apk/debug/app-debug.apk
```

For signed Google Play release AAB:
1. Copy `android/keystore.properties.example` to `android/keystore.properties` (gitignored).
2. Generate your upload keystore with `keytool` and set `storeFile`, `storePassword`, `keyAlias`, `keyPassword`.
3. Run `cd android && ./gradlew bundleRelease`.

---

## 2. Supabase Database & Auth Setup Required Once

1. **Apply instant-parity & native push migration:**
   ```bash
   npx supabase db push
   ```
   This applies `supabase/migrations/20261210100000_splitwise_instant_parity_and_native_push.sql` (instant expense confirmation, instant Splitwise-style settlement recording, and `native_push_tokens`).

2. **Deploy updated Edge Functions (with native wrapper origins):**
   ```bash
   npx supabase functions deploy delete-account
   npx supabase functions deploy send-web-push
   ```
   Both functions allow `https://fall-split.vercel.app`, `https://app.fallsplit.internal` (Android), and `capacitor://app.fallsplit.internal` (iOS).

3. **Allow native deep links in Supabase Auth → URL Configuration → Redirect URLs:**
   - `com.fallsplit.app://auth/callback`
   - `com.fallsplit.app://reset-password`
   - `https://fall-split.vercel.app/auth/callback`
   - `https://fall-split.vercel.app/reset-password`

4. **Optional Firebase Push Notifications (Android):**
   Download `google-services.json` from Firebase Console (`com.fallsplit.app`) into `android/app/google-services.json` (gitignored if private) and re-run `npm run cap:sync`.

---

## 3. Preparing iOS App Store Launch (macOS / Xcode)

All Capacitor 9 iOS configuration files are already generated and maintained:
- `capacitor.config.ts` (`appId: 'com.fallsplit.app'`, `iosScheme: 'capacitor'`, `hostname: 'app.fallsplit.internal'`)
- `ios/App/App/Info.plist` (Camera, Photo Library descriptions, `com.fallsplit.app` URL scheme, `ITSAppUsesNonExemptEncryption=false`)
- `ios/App/App/PrivacyInfo.xcprivacy` (Apple Privacy Manifest)
- `@capacitor/ios` plugins synced via Swift Package Manager (`ios/App/CapApp-SPM/Package.swift`)

On macOS with Xcode installed:
```bash
npm install
npm run cap:ios
```
Before App Store submission:
1. Select your **Apple Developer Team** in **Signing & Capabilities** and add **Push Notifications** + **Associated Domains** (`applinks:fall-split.vercel.app`).
2. Add **Sign in with Apple** if retaining Google Sign-In alongside third-party OAuth (App Store Review Guideline 4.8).
3. In-app **Delete Account** (`Profile → Delete Account`) satisfies Guideline 5.1.1(v).
