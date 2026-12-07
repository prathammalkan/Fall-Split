package com.fallsplit.app;

import android.Manifest;
import android.content.ContentResolver;
import android.database.Cursor;
import android.provider.ContactsContract;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(
    name = "ContactsBridge",
    permissions = {
        @Permission(
            alias = "contacts",
            strings = { Manifest.permission.READ_CONTACTS }
        )
    }
)
public class ContactsBridgePlugin extends Plugin {
    private static final int MAX_CONTACTS = 600;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private static final class ContactHolder {
        final String id;
        String displayName;
        final Set<String> phones = new LinkedHashSet<>();
        final Set<String> emails = new LinkedHashSet<>();

        ContactHolder(String id, String displayName) {
            this.id = id;
            this.displayName = displayName;
        }
    }

    @PluginMethod
    public void getContacts(PluginCall call) {
        if (getPermissionState("contacts") != PermissionState.GRANTED) {
            requestPermissionForAlias("contacts", call, "contactsPermissionCallback");
            return;
        }
        readContactsAsync(call);
    }

    @PermissionCallback
    private void contactsPermissionCallback(PluginCall call) {
        if (getPermissionState("contacts") != PermissionState.GRANTED) {
            JSObject denied = new JSObject();
            denied.put("denied", true);
            denied.put("contacts", new JSArray());
            call.resolve(denied);
            return;
        }
        readContactsAsync(call);
    }

    private void readContactsAsync(PluginCall call) {
        executor.execute(() -> {
            try {
                ContentResolver resolver = getContext().getContentResolver();
                Map<String, ContactHolder> byId = new LinkedHashMap<>();

                String[] phoneProjection = new String[] {
                    ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
                    ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY,
                    ContactsContract.CommonDataKinds.Phone.NUMBER
                };
                try (Cursor phoneCursor = resolver.query(
                    ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                    phoneProjection,
                    null,
                    null,
                    ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY + " ASC"
                )) {
                    if (phoneCursor != null) {
                        int idIdx = phoneCursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.CONTACT_ID);
                        int nameIdx = phoneCursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME_PRIMARY);
                        int numIdx = phoneCursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER);
                        while (phoneCursor.moveToNext()) {
                            String contactId = idIdx >= 0 ? phoneCursor.getString(idIdx) : null;
                            String name = nameIdx >= 0 ? phoneCursor.getString(nameIdx) : null;
                            String number = numIdx >= 0 ? phoneCursor.getString(numIdx) : null;
                            if (contactId == null || number == null) continue;
                            String cleanNum = number.trim();
                            if (cleanNum.isEmpty()) continue;

                            ContactHolder holder = byId.get(contactId);
                            if (holder == null) {
                                if (byId.size() >= MAX_CONTACTS) continue;
                                holder = new ContactHolder(contactId, name != null ? name.trim() : "");
                                byId.put(contactId, holder);
                            }
                            if ((holder.displayName == null || holder.displayName.isEmpty()) && name != null) {
                                holder.displayName = name.trim();
                            }
                            holder.phones.add(cleanNum);
                        }
                    }
                }

                String[] emailProjection = new String[] {
                    ContactsContract.CommonDataKinds.Email.CONTACT_ID,
                    ContactsContract.CommonDataKinds.Email.DISPLAY_NAME_PRIMARY,
                    ContactsContract.CommonDataKinds.Email.ADDRESS
                };
                try (Cursor emailCursor = resolver.query(
                    ContactsContract.CommonDataKinds.Email.CONTENT_URI,
                    emailProjection,
                    null,
                    null,
                    ContactsContract.CommonDataKinds.Email.DISPLAY_NAME_PRIMARY + " ASC"
                )) {
                    if (emailCursor != null) {
                        int idIdx = emailCursor.getColumnIndex(ContactsContract.CommonDataKinds.Email.CONTACT_ID);
                        int nameIdx = emailCursor.getColumnIndex(ContactsContract.CommonDataKinds.Email.DISPLAY_NAME_PRIMARY);
                        int addrIdx = emailCursor.getColumnIndex(ContactsContract.CommonDataKinds.Email.ADDRESS);
                        while (emailCursor.moveToNext()) {
                            String contactId = idIdx >= 0 ? emailCursor.getString(idIdx) : null;
                            String name = nameIdx >= 0 ? emailCursor.getString(nameIdx) : null;
                            String address = addrIdx >= 0 ? emailCursor.getString(addrIdx) : null;
                            if (contactId == null || address == null) continue;
                            String cleanAddr = address.trim().toLowerCase();
                            if (cleanAddr.isEmpty()) continue;

                            ContactHolder holder = byId.get(contactId);
                            if (holder == null) {
                                if (byId.size() >= MAX_CONTACTS) continue;
                                holder = new ContactHolder(contactId, name != null ? name.trim() : "");
                                byId.put(contactId, holder);
                            }
                            if ((holder.displayName == null || holder.displayName.isEmpty()) && name != null) {
                                holder.displayName = name.trim();
                            }
                            holder.emails.add(cleanAddr);
                        }
                    }
                }

                JSArray list = new JSArray();
                List<ContactHolder> holders = new ArrayList<>(byId.values());
                for (ContactHolder holder : holders) {
                    JSObject item = new JSObject();
                    item.put("contactId", holder.id);
                    item.put("displayName", holder.displayName != null ? holder.displayName : "");
                    JSArray phoneArr = new JSArray();
                    for (String p : holder.phones) phoneArr.put(p);
                    JSArray emailArr = new JSArray();
                    for (String e : holder.emails) emailArr.put(e);
                    item.put("phones", phoneArr);
                    item.put("emails", emailArr);
                    list.put(item);
                }

                JSObject result = new JSObject();
                result.put("denied", false);
                result.put("contacts", list);
                call.resolve(result);
            } catch (Exception ex) {
                call.reject("Could not read contacts", ex);
            }
        });
    }
}
