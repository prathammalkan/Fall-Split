import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { ROUTES } from '../../app/routes';

export function LegalLinks() {
  return (
    <nav
      aria-label="Legal and support"
      className="text-muted flex flex-wrap justify-center gap-x-5 gap-y-2 text-xs font-medium"
    >
      <Link className="hover:text-primary underline-offset-4 hover:underline" to={ROUTES.privacy}>
        Privacy
      </Link>
      <Link className="hover:text-primary underline-offset-4 hover:underline" to={ROUTES.terms}>
        Terms
      </Link>
      <Link className="hover:text-primary underline-offset-4 hover:underline" to={ROUTES.support}>
        Support
      </Link>
    </nav>
  );
}

function LegalDocument({ title, children }: { title: string; children: ReactNode }) {
  const { session } = useAuth();
  const homePath = session ? ROUTES.home : ROUTES.login;

  return (
    <main className="safe-screen text-primary min-h-[100dvh] px-4 py-8 sm:py-12">
      <div className="mx-auto max-w-3xl">
        <div className="card-elevated rounded-3xl p-6 sm:p-9">
          <header className="mb-7 border-b border-[var(--surface-glass-border)] pb-6">
            <Link
              className="text-muted hover:text-primary inline-flex items-center gap-1.5 text-sm font-medium underline-offset-4 hover:underline"
              to={homePath}
            >
              ← Fall Split
            </Link>
            <h1 className="mt-4 text-3xl font-bold tracking-tight">{title}</h1>
            <p className="text-secondary mt-2 text-sm">
              Private-use expense-sharing application for personal use among friends.
            </p>
            <p className="text-muted mt-1 text-xs">Effective date: December 8, 2026</p>
          </header>
          <article className="text-secondary [&_h2]:text-primary space-y-6 text-sm leading-7 [&_h2]:mb-2 [&_h2]:text-base [&_h2]:font-semibold sm:[&_h2]:text-lg [&_li]:ml-5 [&_li]:list-disc">
            {children}
          </article>
          <footer className="mt-9 border-t border-[var(--surface-glass-border)] pt-6">
            <LegalLinks />
            <p className="text-muted mt-4 text-center text-xs">
              <Link className="hover:text-primary underline-offset-4 hover:underline" to={homePath}>
                {session ? 'Back to Fall Split' : 'Sign in'}
              </Link>
            </p>
          </footer>
        </div>
      </div>
    </main>
  );
}

export function PrivacyPage() {
  return (
    <LegalDocument title="Privacy Policy">
      <section>
        <h2>1. Project purpose and scope</h2>
        <p>
          Fall Split is a private, non-commercial shared expense ledger web and mobile application
          (available via browser PWA, Android, and iOS) built and maintained by{' '}
          <strong>Pratham Malkan</strong> for personal use among friends. It is not offered as a
          commercial financial product or public SaaS service.
        </p>
      </section>
      <section>
        <h2>2. Information we handle</h2>
        <ul>
          <li>
            <strong>Account &amp; Profile Data:</strong> Email address, authentication identifier,
            display name, unique username, optional biography, avatar URL, and optional UPI ID.
          </li>
          <li>
            <strong>Social &amp; Ledger Records:</strong> Friend connections, invite tokens, group
            memberships, shared expense titles, notes, categories, dates, integer-paise amounts,
            split allocations, and settlement records.
          </li>
          <li>
            <strong>Notifications:</strong> In-app activity notifications, notification preferences,
            Web Push subscription endpoints, and native device push tokens (Android/iOS) when you
            opt in to alerts.
          </li>
        </ul>
      </section>
      <section>
        <h2>3. How information is used and shared</h2>
        <p>
          Information is used solely to authenticate your session, reconcile shared INR balances in
          integer paise, maintain shared group and friend ledgers, and deliver requested
          notifications. Expense and settlement details are visible strictly to participants
          authorized in that friend pair or group. When settling up, your counterparty may view the
          UPI ID you chose to save so they can open an external UPI app; Fall Split never processes,
          holds, or verifies monetary transfers.
        </p>
      </section>
      <section>
        <h2>4. Hosting and infrastructure</h2>
        <p>
          Fall Split uses <strong>Supabase</strong> (authentication, PostgreSQL with Row Level
          Security, and server-side Edge Functions) and <strong>Vercel</strong> (web hosting and
          Content Security Policy enforcement). The app uses native system fonts with zero
          advertising trackers or third-party analytics SDKs.
        </p>
      </section>
      <section>
        <h2>5. Browser storage</h2>
        <p>
          Authentication tokens, theme preference, and lightweight non-sensitive view caches are
          stored in <code>localStorage</code> and cleared on sign-out. The Service Worker precaches
          static app assets only and never caches private ledger API responses.
        </p>
      </section>
      <section>
        <h2>6. Data export, retention, and account deletion</h2>
        <p>
          You can export your ledger anytime from <strong>Account</strong> (JSON) or CSV exports
          from Friends, Groups, and Activity, or permanently erase your account via{' '}
          <strong>Account → Delete account</strong>. Account deletion cancels pending friend
          requests, revokes your invite tokens, deletes your push subscriptions and notifications,
          pseudonymizes your profile (replacing your name with <code>[Deleted User]</code> and
          clearing avatar, bio, and UPI ID), and permanently removes your Supabase Auth account.
          Pseudonymized shared expense amounts remain strictly so existing friends&apos; balances
          stay mathematically accurate.
        </p>
      </section>
      <section>
        <h2>7. Contact and Grievance Officer</h2>
        <p>
          For privacy inquiries, data access/erasure requests, or DPDP Act, 2023 grievance
          redressal, contact the Developer &amp; Grievance Officer, <strong>Pratham Malkan</strong>,
          at{' '}
          <a
            href="mailto:karmamusic4462@gmail.com"
            className="text-[rgb(var(--color-accent-text))] underline underline-offset-4"
          >
            karmamusic4462@gmail.com
          </a>
          .
        </p>
      </section>
    </LegalDocument>
  );
}

export function TermsPage() {
  return (
    <LegalDocument title="Terms & Conditions">
      <section>
        <h2>1. Private application notice</h2>
        <p>
          Fall Split is a private personal-use project built by <strong>Pratham Malkan</strong> for
          shared bill tracking among friends. By creating an account or accessing the application,
          you agree to record expenses honestly and resolve personal financial disagreements
          directly with fellow participants.
        </p>
      </section>
      <section>
        <h2>2. User responsibilities</h2>
        <ul>
          <li>Provide accurate registration details and safeguard your credentials and device.</li>
          <li>Record shared expenses, split allocations, and settlements truthfully.</li>
          <li>Do not abuse push alerts, invite links, or shared ledger tools.</li>
        </ul>
      </section>
      <section>
        <h2>3. Shared ledger calculations and external payments</h2>
        <p>
          Fall Split is an accounting and calculation utility. Fall Split is not a bank, escrow
          provider, payment aggregator, or money transmitter. All UPI or cash transfers happen
          directly between individuals outside the app; an in-app settlement serves purely as a
          bookkeeping record.
        </p>
      </section>
      <section>
        <h2>4. Governing law and contact</h2>
        <p>
          These Terms are governed by the laws of India, with exclusive jurisdiction of competent
          courts in India. For support or legal notices, contact{' '}
          <a
            href="mailto:karmamusic4462@gmail.com"
            className="text-[rgb(var(--color-accent-text))] underline underline-offset-4"
          >
            karmamusic4462@gmail.com
          </a>
          .
        </p>
      </section>
    </LegalDocument>
  );
}

export function SupportPage() {
  return (
    <LegalDocument title="Contact & Support">
      <section>
        <h2>Private application support</h2>
        <p>
          Fall Split is maintained privately for personal use among friends. For bug reports,
          account assistance, or security disclosures, contact <strong>Pratham Malkan</strong> at{' '}
          <a
            href="mailto:karmamusic4462@gmail.com"
            className="text-[rgb(var(--color-accent-text))] underline underline-offset-4"
          >
            karmamusic4462@gmail.com
          </a>
          .
        </p>
      </section>
      <section>
        <h2>Push notifications</h2>
        <p>
          If push alerts do not arrive on web or mobile, open <strong>Account → Push Alerts</strong>
          , verify notification permissions are allowed in your browser or device settings, and
          ensure OS Focus / Do Not Disturb modes are off.
        </p>
      </section>
      <section>
        <h2>Data export and account deletion</h2>
        <p>
          You can download your account records as JSON anytime from <strong>Account</strong> (and
          CSV statements from Activity, Friends, or Groups), or permanently delete your account via{' '}
          <strong>Account → Delete account</strong>.
        </p>
      </section>
    </LegalDocument>
  );
}
