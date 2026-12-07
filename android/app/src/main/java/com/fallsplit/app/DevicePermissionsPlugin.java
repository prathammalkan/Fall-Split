package com.fallsplit.app;

import android.Manifest;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.util.Base64;

import androidx.activity.result.ActivityResult;
import androidx.core.app.NotificationManagerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(
    name = "DevicePermissions",
    permissions = {
        @Permission(
            alias = "contacts",
            strings = { Manifest.permission.READ_CONTACTS }
        ),
        @Permission(
            alias = "camera",
            strings = { Manifest.permission.CAMERA }
        ),
        @Permission(
            alias = "notifications",
            strings = { Manifest.permission.POST_NOTIFICATIONS }
        ),
        @Permission(
            alias = "photos",
            strings = { Manifest.permission.READ_MEDIA_IMAGES }
        ),
        @Permission(
            alias = "photosLegacy",
            strings = { Manifest.permission.READ_EXTERNAL_STORAGE }
        )
    }
)
public class DevicePermissionsPlugin extends Plugin {
    private static final int MAX_PICKED_IMAGE_BYTES = 12 * 1024 * 1024;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private String resolveAlias(String key) {
        if ("photos".equals(key)) {
            return Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ? "photos" : "photosLegacy";
        }
        return key;
    }

    private String toJsState(PermissionState state) {
        if (state == null) return "prompt";
        switch (state) {
            case GRANTED:
                return "granted";
            case DENIED:
                return "denied";
            case PROMPT_WITH_RATIONALE:
                return "prompt-with-rationale";
            case PROMPT:
            default:
                return "prompt";
        }
    }

    private String resolveState(String key) {
        Context context = getContext();
        if ("notifications".equals(key)) {
            boolean notificationsEnabled = NotificationManagerCompat.from(context).areNotificationsEnabled();
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                return notificationsEnabled ? "granted" : "denied";
            }
            PermissionState state = getPermissionState("notifications");
            if (state == PermissionState.GRANTED && !notificationsEnabled) {
                return "denied";
            }
            return toJsState(state);
        }

        if ("contacts".equals(key) || "camera".equals(key) || "photos".equals(key)) {
            String alias = resolveAlias(key);
            return toJsState(getPermissionState(alias));
        }

        return "unsupported";
    }

    private JSObject buildSnapshot() {
        JSObject snapshot = new JSObject();
        snapshot.put("contacts", resolveState("contacts"));
        snapshot.put("camera", resolveState("camera"));
        snapshot.put("notifications", resolveState("notifications"));
        snapshot.put("photos", resolveState("photos"));
        return snapshot;
    }

    @PluginMethod
    public void checkAllPermissions(PluginCall call) {
        call.resolve(buildSnapshot());
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        String key = call.getString("permission", "");
        if (!"contacts".equals(key) && !"camera".equals(key) && !"notifications".equals(key) && !"photos".equals(key)) {
            call.reject("Unsupported permission key: " + key);
            return;
        }

        if ("notifications".equals(key) && Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            JSObject result = new JSObject();
            result.put("permission", key);
            result.put("state", resolveState(key));
            result.put("snapshot", buildSnapshot());
            call.resolve(result);
            return;
        }

        String alias = resolveAlias(key);
        if (getPermissionState(alias) == PermissionState.GRANTED) {
            JSObject result = new JSObject();
            result.put("permission", key);
            result.put("state", resolveState(key));
            result.put("snapshot", buildSnapshot());
            call.resolve(result);
            return;
        }

        requestPermissionForAlias(alias, call, "onPermissionResult");
    }

    @PermissionCallback
    private void onPermissionResult(PluginCall call) {
        String key = call.getString("permission", "");
        JSObject result = new JSObject();
        result.put("permission", key);
        result.put("state", resolveState(key));
        result.put("snapshot", buildSnapshot());
        call.resolve(result);
    }

    @PluginMethod
    public void pickImage(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.setType("image/*");
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[] { "image/jpeg", "image/png", "image/webp" });
        startActivityForResult(call, Intent.createChooser(intent, "Select receipt image"), "onPickImageResult");
    }

    @ActivityCallback
    private void onPickImageResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }

        final Uri uri = result.getData().getData();
        executor.execute(() -> {
            try {
                ContentResolver resolver = getContext().getContentResolver();
                String mimeType = resolver.getType(uri);
                if (mimeType == null || mimeType.isEmpty()) {
                    mimeType = "image/jpeg";
                }

                String fileName = "receipt.jpg";
                try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
                    if (cursor != null && cursor.moveToFirst()) {
                        int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                        if (idx >= 0) {
                            String candidate = cursor.getString(idx);
                            if (candidate != null && !candidate.trim().isEmpty()) {
                                fileName = candidate.trim();
                            }
                        }
                    }
                }

                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buffer = new byte[16384];
                int total = 0;
                try (InputStream in = resolver.openInputStream(uri)) {
                    if (in == null) {
                        call.reject("Could not read selected image.");
                        return;
                    }
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        total += read;
                        if (total > MAX_PICKED_IMAGE_BYTES) {
                            JSObject tooLarge = new JSObject();
                            tooLarge.put("tooLarge", true);
                            call.resolve(tooLarge);
                            return;
                        }
                        out.write(buffer, 0, read);
                    }
                }

                JSObject payload = new JSObject();
                payload.put("cancelled", false);
                payload.put("base64", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
                payload.put("mimeType", mimeType);
                payload.put("fileName", fileName);
                call.resolve(payload);
            } catch (Exception ex) {
                call.reject("Could not load selected image.", ex);
            }
        });
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Context context = getContext();
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
        intent.setData(Uri.fromParts("package", context.getPackageName(), null));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
            JSObject res = new JSObject();
            res.put("opened", true);
            call.resolve(res);
        } catch (Exception ex) {
            call.reject("Could not open app settings", ex);
        }
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        Context context = getContext();
        Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
        intent.putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
            JSObject res = new JSObject();
            res.put("opened", true);
            call.resolve(res);
        } catch (Exception ex) {
            openAppSettings(call);
        }
    }
}
