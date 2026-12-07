import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.fallsplit.app',
  appName: 'Fall Split',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
    iosScheme: 'capacitor',
    hostname: 'app.fallsplit.internal',
  },
  android: {
    allowMixedContent: false,
    backgroundColor: '#09090b',
  },
  ios: {
    contentInset: 'always',
    scheme: 'Fall Split',
    backgroundColor: '#09090b',
  },
  plugins: {
    SplashScreen: {
      launchAutoHide: false,
      backgroundColor: '#09090b',
      showSpinner: false,
    },
    Keyboard: {
      resize: 'body',
      resizeOnFullScreen: true,
    },
    StatusBar: {
      style: 'DARK',
      overlaysWebView: false,
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
  },
};

export default config;
