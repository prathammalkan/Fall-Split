import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { db } from '../../../lib/supabase';
import { invalidateLedgerCaches } from '../../../lib/pageCache';
import { Spinner } from '../../../components/ui/Spinner';
import type { Profile } from '../../../types';

const profileSchema = z.object({
  display_name: z.string().min(1, 'Name is required').max(60, 'Name too long'),
  username: z
    .string()
    .min(3, 'Min 3 characters')
    .max(30, 'Max 30 characters')
    .regex(/^[a-z0-9_]+$/, 'Only lowercase letters, numbers, underscores'),
  bio: z.string().max(160, 'Max 160 characters').optional(),
  // UPI ID must be name@provider format; empty string is allowed (clears the field)
  // Regex aligned with DB constraint: ^[a-zA-Z0-9._\-]+@[a-zA-Z0-9]+$
  upi_id: z
    .string()
    .max(50)
    .refine((v) => v === '' || /^[a-zA-Z0-9._-]+@[a-zA-Z0-9]+$/.test(v), {
      message: 'Invalid UPI ID (e.g. yourname@upi or 9999999999@paytm)',
    })
    .optional(),
  phone_discovery: z
    .string()
    .max(20)
    .refine(
      (v) => {
        const clean = v.trim();
        if (!clean) return true;
        const digits = clean.replace(/[^0-9]/g, '');
        return digits.length >= 7 && digits.length <= 15;
      },
      { message: 'Enter 7–15 digits or leave blank' }
    )
    .optional(),
});

type ProfileForm = z.infer<typeof profileSchema>;

interface ProfileEditFormProps {
  userId: string;
  profile: Profile;
  refreshProfile: () => Promise<void>;
  onError: (msg: string | null) => void;
  onSaved: () => void;
}

export function ProfileEditForm({
  userId,
  profile,
  refreshProfile,
  onError,
  onSaved,
}: ProfileEditFormProps) {
  const [saving, setSaving] = useState(false);

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<ProfileForm>({
    resolver: zodResolver(profileSchema),
    defaultValues: {
      display_name: profile.display_name,
      username: profile.username,
      bio: profile.bio ?? '',
      upi_id: profile.upi_id ?? '',
    },
  });

  useEffect(() => {
    reset({
      display_name: profile.display_name,
      username: profile.username,
      bio: profile.bio ?? '',
      upi_id: profile.upi_id ?? '',
    });
  }, [profile, reset]);

  const onSave = async (data: ProfileForm) => {
    if (saving) return;
    setSaving(true);
    onError(null);

    const cleanDisplayName = data.display_name.trim();
    const cleanUsername = data.username.trim().toLowerCase();
    const cleanBio = data.bio?.trim() || null;
    const cleanUpiId = data.upi_id?.trim() || null;

    let writeSucceeded = false;

    try {
      const { error: updateError } = await db
        .from('profiles')
        .update({
          display_name: cleanDisplayName,
          username: cleanUsername,
          bio: cleanBio,
          upi_id: cleanUpiId,
        })
        .eq('id', userId);

      if (updateError) {
        if (import.meta.env.DEV) {
          console.error('[ProfilePage] Profile update failed:', {
            code: updateError.code,
            message: updateError.message,
            details: updateError.details,
            hint: updateError.hint,
          });
        }

        const msg = updateError.message || '';
        const code = updateError.code || '';

        if (code === '23505' || msg.includes('unique') || msg.includes('already exists')) {
          onError('Username already taken. Please choose another.');
        } else if (code === '23514' && (msg.includes('upi_id') || msg.includes('upi_id_format'))) {
          onError('Invalid UPI ID format. Use name@bank or leave blank.');
        } else if (
          code === '23514' &&
          (msg.includes('username') || msg.includes('username_format'))
        ) {
          onError(
            'Username must be 3–30 characters with lowercase letters, numbers, or underscores.'
          );
        } else if (
          code === '23514' &&
          (msg.includes('display_name') || msg.includes('display_name_length'))
        ) {
          onError('Display name must be between 1 and 60 characters.');
        } else if (code === '42501' || msg.includes('permission denied')) {
          onError('You do not have permission to update this profile.');
        } else if (
          msg.includes('network') ||
          msg.includes('fetch') ||
          msg.includes('Failed to fetch')
        ) {
          onError('Network error. Please check your connection and try again.');
        } else {
          onError('Failed to save profile. Please check your inputs and try again.');
        }
        return;
      }

      writeSucceeded = true;

      const cleanPhone = data.phone_discovery?.trim() ?? '';
      if (cleanPhone && typeof db?.rpc === 'function') {
        const { error: phoneErr } = await db.rpc('set_my_phone_contact', {
          p_phone: cleanPhone,
        });
        if (phoneErr) {
          onError('Profile saved, but phone discovery update failed. Check the number and retry.');
          return;
        }
      }

      try {
        invalidateLedgerCaches(userId);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
        }
        await refreshProfile();
        onSaved();
      } catch (refreshErr) {
        if (import.meta.env.DEV) {
          console.error('[ProfilePage] Profile updated but refresh failed:', refreshErr);
        }
        onError(
          'Profile changes were saved, but your view could not be refreshed. Please reload the page.'
        );
      }
    } catch (err) {
      if (import.meta.env.DEV) {
        console.error('[ProfilePage] Unexpected error during profile save:', err);
      }
      if (writeSucceeded) {
        onError(
          'Profile changes were saved, but your view could not be refreshed. Please reload the page.'
        );
      } else {
        const errMessage = err instanceof Error ? err.message : '';
        if (errMessage.includes('network') || errMessage.includes('fetch')) {
          onError('Network error. Please check your connection and try again.');
        } else {
          onError('An unexpected error occurred while saving your profile. Please try again.');
        }
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit(onSave)} className="card mb-6 space-y-4">
      <div>
        <label
          htmlFor="profile-display-name"
          className="text-secondary mb-1 block text-sm font-medium"
        >
          Display name
        </label>
        <input
          {...register('display_name')}
          id="profile-display-name"
          className="input"
          aria-label="Display name"
        />
        {errors.display_name && (
          <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
            {errors.display_name.message}
          </p>
        )}
      </div>
      <div>
        <label htmlFor="profile-username" className="text-secondary mb-1 block text-sm font-medium">
          Username
        </label>
        <input
          {...register('username')}
          id="profile-username"
          className="input"
          aria-label="Username"
        />
        {errors.username && (
          <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
            {errors.username.message}
          </p>
        )}
      </div>
      <div>
        <label htmlFor="profile-bio" className="text-secondary mb-1 block text-sm font-medium">
          Bio
        </label>
        <textarea
          {...register('bio')}
          id="profile-bio"
          className="input"
          rows={2}
          aria-label="Bio"
        />
      </div>
      <div>
        <label htmlFor="profile-upi-id" className="text-secondary mb-1 block text-sm font-medium">
          UPI ID
        </label>
        <input
          {...register('upi_id')}
          id="profile-upi-id"
          className="input"
          placeholder="yourname@upi"
          autoComplete="off"
          aria-label="UPI ID"
        />
        {errors.upi_id && (
          <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">{errors.upi_id.message}</p>
        )}
        <p className="text-muted mt-1 text-xs">Used for UPI payment links</p>
      </div>
      <div>
        <label
          htmlFor="profile-phone-discovery"
          className="text-secondary mb-1 block text-sm font-medium"
        >
          Phone for friend lookup (optional)
        </label>
        <input
          {...register('phone_discovery')}
          id="profile-phone-discovery"
          type="tel"
          className="input"
          placeholder="+91 98765 43210"
          autoComplete="tel"
          aria-label="Phone for friend lookup"
        />
        {errors.phone_discovery && (
          <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
            {errors.phone_discovery.message}
          </p>
        )}
        <p className="text-muted mt-1 text-xs">
          Stored only as an irreversible SHA-256 hash so phonebook contacts can find you.
        </p>
      </div>
      <button type="submit" className="btn-primary w-full" disabled={saving}>
        {saving ? <Spinner size={18} /> : null}
        Save changes
      </button>
    </form>
  );
}
