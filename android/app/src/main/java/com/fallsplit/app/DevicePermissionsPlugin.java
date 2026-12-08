package com.fallsplit.app;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.lang.reflect.Method;
import java.util.List;

@CapacitorPlugin(
    name = "DevicePermissions",
    permissions = {
        @Permission(
            alias = "camera",
            strings = { Manifest.permission.CAMERA }
        ),
        @Permission(
            alias = "notifications",
            strings = { Manifest.permission.POST_NOTIFICATIONS }
        )
    }
)
public class DevicePermissionsPlugin extends Plugin {
    private static final String DEFAULT_CHANNEL_ID = "fallsplit_updates";

    private void ensureUpdatesChannel() {
        Context context = getContext();
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel existing = manager.getNotificationChannel(DEFAULT_CHANNEL_ID);
        if (existing != null) return;
        NotificationChannel channel = new NotificationChannel(
            DEFAULT_CHANNEL_ID,
            "Expense & Settlement Updates",
            NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription("New shared expenses, reminders, and settled balances");
        manager.createNotificationChannel(channel);
    }

    private boolean isFirebaseReady() {
        Context context = getContext();
        if (context == null) return false;
        int googleAppId = context.getResources().getIdentifier(
            "google_app_id",
            "string",
            context.getPackageName()
        );
        if (googleAppId == 0) {
            return false;
        }
        try {
            Class<?> firebaseAppClass = Class.forName("com.google.firebase.FirebaseApp");
            Method getAppsMethod = firebaseAppClass.getMethod("getApps", Context.class);
            Object appsObj = getAppsMethod.invoke(null, context);
            if (appsObj instanceof List<?> apps && !apps.isEmpty()) {
                return true;
            }
            Method initMethod = firebaseAppClass.getMethod("initializeApp", Context.class);
            return initMethod.invoke(null, context) != null;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private boolean isNotificationGranted() {
        Context context = getContext();
        if (context == null) return false;
        boolean osEnabled = NotificationManagerCompat.from(context).areNotificationsEnabled();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return osEnabled && getPermissionState("notifications") == PermissionState.GRANTED;
        }
        return osEnabled;
    }

    private String resolvePermissionState(String alias) {
        if ("notifications".equals(alias)) {
            if (isNotificationGranted()) return "granted";
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                return "denied";
            }
        }

        PermissionState state = getPermissionState(alias);
        if (state == null) return "prompt";
        return switch (state) {
            case GRANTED -> "granted";
            case DENIED -> "denied";
            default -> "prompt";
        };
    }

    private JSObject buildSnapshot() {
        JSObject snapshot = new JSObject();
        snapshot.put("camera", resolvePermissionState("camera"));
        snapshot.put("notifications", resolvePermissionState("notifications"));
        return snapshot;
    }

    @SuppressWarnings("deprecation")
    private List<ResolveInfo> queryUpiHandlers(PackageManager pm, Intent intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return pm.queryIntentActivities(
                intent,
                PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY)
            );
        }
        return pm.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY);
    }

    @PluginMethod
    public void checkAllPermissions(PluginCall call) {
        call.resolve(buildSnapshot());
    }

    @PluginMethod
    public void isPushConfigured(PluginCall call) {
        JSObject result = new JSObject();
        result.put("configured", isFirebaseReady());
        call.resolve(result);
    }

    @PluginMethod
    public void createNotificationChannel(PluginCall call) {
        ensureUpdatesChannel();
        JSObject result = new JSObject();
        result.put("ok", true);
        result.put("channelId", DEFAULT_CHANNEL_ID);
        call.resolve(result);
    }

    @PluginMethod
    public void sendLocalTestNotification(PluginCall call) {
        if (!isNotificationGranted()) {
            JSObject denied = new JSObject();
            denied.put("ok", false);
            denied.put("message", "Enable Notifications in Android settings to test alerts.");
            call.resolve(denied);
            return;
        }

        ensureUpdatesChannel();
        Context context = getContext();
        Intent launchIntent = new Intent(context, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        launchIntent.putExtra("url", "/notifications");

        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pendingIntent = PendingIntent.getActivity(context, 4201, launchIntent, flags);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, DEFAULT_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Fall Split alerts active")
            .setContentText("New shared expenses, reminders, and settlements will appear here.")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent);

        try {
            NotificationManagerCompat.from(context).notify(4201, builder.build());
            JSObject ok = new JSObject();
            ok.put("ok", true);
            ok.put("message", "Test alert posted to your Android notification shade.");
            call.resolve(ok);
        } catch (SecurityException err) {
            JSObject fail = new JSObject();
            fail.put("ok", false);
            fail.put("message", "Notification permission is required on this Android device.");
            call.resolve(fail);
        }
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        String key = call.getString("permission", "");
        if ("notifications".equals(key)) {
            if (isNotificationGranted()) {
                JSObject result = new JSObject();
                result.put("permission", "notifications");
                result.put("state", "granted");
                result.put("snapshot", buildSnapshot());
                call.resolve(result);
                return;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                requestPermissionForAlias("notifications", call, "onPermissionResult");
            } else {
                openNotificationSettingsInternal();
                JSObject result = new JSObject();
                result.put("permission", "notifications");
                result.put("state", resolvePermissionState("notifications"));
                result.put("snapshot", buildSnapshot());
                call.resolve(result);
            }
            return;
        }

        if ("camera".equals(key)) {
            requestPermissionForAlias("camera", call, "onPermissionResult");
            return;
        }

        call.reject("Unsupported permission key: " + key);
    }

    @PermissionCallback
    private void onPermissionResult(PluginCall call) {
        String key = call.getString("permission", "");
        JSObject result = new JSObject();
        result.put("permission", key);
        result.put("state", resolvePermissionState(key));
        result.put("snapshot", buildSnapshot());
        call.resolve(result);
    }

    @PluginMethod
    public void launchUpi(PluginCall call) {
        String rawUrl = call.getString("url", "");
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            JSObject invalid = new JSObject();
            invalid.put("launched", false);
            invalid.put("reason", "invalid_url");
            call.resolve(invalid);
            return;
        }

        Uri uri;
        try {
            uri = Uri.parse(rawUrl.trim());
        } catch (Exception ignored) {
            JSObject invalid = new JSObject();
            invalid.put("launched", false);
            invalid.put("reason", "invalid_url");
            call.resolve(invalid);
            return;
        }

        if (!"upi".equals(uri.getScheme()) || !"pay".equals(uri.getHost())) {
            JSObject invalid = new JSObject();
            invalid.put("launched", false);
            invalid.put("reason", "invalid_url");
            call.resolve(invalid);
            return;
        }

        String pa = uri.getQueryParameter("pa");
        if (pa == null || !pa.contains("@")) {
            JSObject invalid = new JSObject();
            invalid.put("launched", false);
            invalid.put("reason", "invalid_url");
            call.resolve(invalid);
            return;
        }

        Context context = getContext();
        Activity activity = getActivity();
        if (context == null || activity == null) {
            JSObject unavailable = new JSObject();
            unavailable.put("launched", false);
            unavailable.put("reason", "unavailable");
            call.resolve(unavailable);
            return;
        }

        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
        List<ResolveInfo> handlers = queryUpiHandlers(context.getPackageManager(), intent);
        if (handlers == null || handlers.isEmpty()) {
            JSObject missing = new JSObject();
            missing.put("launched", false);
            missing.put("reason", "no_upi_app");
            call.resolve(missing);
            return;
        }

        try {
            activity.startActivity(Intent.createChooser(intent, "Pay via UPI"));
            JSObject ok = new JSObject();
            ok.put("launched", true);
            call.resolve(ok);
        } catch (ActivityNotFoundException ignored) {
            JSObject missing = new JSObject();
            missing.put("launched", false);
            missing.put("reason", "no_upi_app");
            call.resolve(missing);
        }
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Context context = getContext();
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
        intent.setData(Uri.fromParts("package", context.getPackageName(), null));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(intent);
        call.resolve();
    }

    private void openNotificationSettingsInternal() {
        Context context = getContext();
        Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(intent);
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        openNotificationSettingsInternal();
        call.resolve();
    }
}
