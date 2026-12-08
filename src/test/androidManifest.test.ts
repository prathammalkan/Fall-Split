import { describe, expect, it } from 'vitest';
import androidManifestSource from '../../android/app/src/main/AndroidManifest.xml?raw';
import mainActivitySource from '../../android/app/src/main/java/com/fallsplit/app/MainActivity.java?raw';
import devicePermissionsSource from '../../android/app/src/main/java/com/fallsplit/app/DevicePermissionsPlugin.java?raw';
import stringsXmlSource from '../../android/app/src/main/res/values/strings.xml?raw';
import proguardSource from '../../android/app/proguard-rules.pro?raw';

const javaPluginFiles = import.meta.glob(
  '../../android/app/src/main/java/com/fallsplit/app/*.java'
);

describe('Android Release Readiness Contract', () => {
  it('declares only minimal required permissions in AndroidManifest.xml with zero Play-restricted storage/contact scopes', () => {
    expect(androidManifestSource).toContain('android.permission.INTERNET');
    expect(androidManifestSource).toContain('android.permission.CAMERA');
    expect(androidManifestSource).toContain('android.permission.POST_NOTIFICATIONS');
    expect(androidManifestSource).toContain('android.hardware.camera" android:required="false"');

    expect(androidManifestSource).not.toContain('READ_CONTACTS');
    expect(androidManifestSource).not.toContain('READ_MEDIA_IMAGES');
    expect(androidManifestSource).not.toContain('READ_EXTERNAL_STORAGE');
    expect(androidManifestSource).toContain('android:scheme="upi"');
    expect(androidManifestSource).toContain('android:scheme="@string/custom_url_scheme"');
    expect(androidManifestSource).toContain('android:host="fall-split.vercel.app"');
    expect(stringsXmlSource).toContain(
      '<string name="custom_url_scheme">com.fallsplit.app</string>'
    );
  });

  it('removes dead ContactsBridgePlugin and registers only active native plugins in MainActivity', () => {
    const fileNames = Object.keys(javaPluginFiles).map((p) => p.split('/').pop());
    expect(fileNames).not.toContain('ContactsBridgePlugin.java');
    expect(fileNames).toContain('MainActivity.java');
    expect(fileNames).toContain('DevicePermissionsPlugin.java');

    expect(mainActivitySource).not.toContain('ContactsBridgePlugin');
    expect(mainActivitySource).toContain('registerPlugin(DevicePermissionsPlugin.class)');
    expect(mainActivitySource).toContain('EdgeToEdge.enable(this)');

    expect(devicePermissionsSource).not.toContain('READ_CONTACTS');
    expect(devicePermissionsSource).not.toContain('READ_MEDIA_IMAGES');
    expect(devicePermissionsSource).not.toContain('pickImage');
    expect(devicePermissionsSource).toContain('public void launchUpi(PluginCall call)');
  });

  it('keeps Capacitor plugin annotations and ML Kit registrars intact in proguard-rules.pro', () => {
    expect(proguardSource).toContain('com.fallsplit.app.MainActivity');
    expect(proguardSource).toContain('@com.getcapacitor.annotation.CapacitorPlugin');
    expect(proguardSource).toContain('com.google.firebase.components.ComponentRegistrar');
  });
});
