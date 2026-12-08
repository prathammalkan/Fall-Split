import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { invalidateLedgerCaches } from '../../lib/pageCache';
import { Spinner } from '../../components/ui/Spinner';
import type { Profile } from '../../types';

const profileSchema = z.object({
  display_name: z.string().min(1, 'Name is required').max(60, 'Name too long'),
  username: z
    .string()
    .min(3, 'Min 3 characters')
    .max(30, 'Max 30 characters')
    .regex(/^[a-z0-9_]+$/, 'Only lowercase letters, numbers, underscores'),
  bio: z.string().max(160, 'Max 160 characters').optional(),
  upi_id: z
    .string()
    .max(50)
    .refine((v) => v === '' || /^[a-zA-Z0-9._-]+@[a-zA-Z0-9]+$/.test(v), {
      message: 'Invalid UPI ID (e.g. yourname@upi or 9999999999@paytm)',
    })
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

      try {
        invalidateLedgerCaches(userId);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('fs:ledger-updated'));
        }
        await refreshProfile();
        onSaved();
      } catch {
        onError(
          'Profile changes were saved, but your view could not be refreshed. Please reload the page.'
        );
      }
    } catch {
      if (!writeSucceeded) {
        onError('An unexpected error occurred while saving your profile. Please try again.');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit(onSave)} className="card mb-5 space-y-4">
      <div>
        <label htmlFor="profile-display-name" className="section-title mb-1 block">
          Display name
        </label>
        <input
          id="profile-display-name"
          {...register('display_name')}
          className="input"
          placeholder="Your name"
        />
        {errors.display_name && (
          <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
            {errors.display_name.message}
          </p>
        )}
      </div>

      <div>
        <label htmlFor="profile-username" className="section-title mb-1 block">
          Username
        </label>
        <div className="relative">
          <span className="text-muted absolute top-1/2 left-3.5 -translate-y-1/2 text-sm">@</span>
          <input
            id="profile-username"
            {...register('username')}
            className="input pl-7"
            placeholder="username"
          />
        </div>
        {errors.username && (
          <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">
            {errors.username.message}
          </p>
        )}
      </div>

      <div>
        <label htmlFor="profile-bio" className="section-title mb-1 block">
          Bio
        </label>
        <textarea
          id="profile-bio"
          {...register('bio')}
          className="input"
          rows={2}
          placeholder="Short note (optional)"
        />
        {errors.bio && (
          <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">{errors.bio.message}</p>
        )}
      </div>

      <div>
        <label htmlFor="profile-upi-id" className="section-title mb-1 block">
          UPI ID (for settlements)
        </label>
        <input
          id="profile-upi-id"
          {...register('upi_id')}
          className="input"
          placeholder="yourname@upi"
        />
        <p className="text-muted mt-1 text-xs">
          Friends only see your UPI ID when settling up with you.
        </p>
        {errors.upi_id && (
          <p className="mt-1 text-xs text-[rgb(var(--color-negative))]">{errors.upi_id.message}</p>
        )}
      </div>

      <button type="submit" className="btn-primary w-full" disabled={saving}>
        {saving ? <Spinner size={16} /> : null}
        Save changes
      </button>
    </form>
  );
}
