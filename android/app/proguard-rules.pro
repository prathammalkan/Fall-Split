# Add project specific ProGuard rules here.
# By default, the flags in this file are appended to flags specified
# in the Android SDK tools proguard-android.txt.

-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,SourceFile,LineNumberTable

# Preserve Capacitor custom plugin entry points and reflective callbacks under R8 full mode
-keep public class com.fallsplit.app.MainActivity { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin public class com.fallsplit.app.** {
    @com.getcapacitor.annotation.PermissionCallback <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
    @com.getcapacitor.PluginMethod public <methods>;
}

# Preserve ML Kit barcode component registrars on AGP 9 R8
-keep class * implements com.google.firebase.components.ComponentRegistrar { <init>(); }
