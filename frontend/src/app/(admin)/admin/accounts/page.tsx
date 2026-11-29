import type { Metadata } from 'next';
import { AccountsApp } from '@/components/admin/accounts/AccountsApp';

export const metadata: Metadata = {
  title: 'Accounts & access',
  // Restricted area. A leaked admin URL must never reach a search index.
  robots: { index: false, follow: false, nocache: true },
};

/**
 * Accounts and application access: which JMK apps each person may open.
 *
 * Ships no data. Everything is fetched at runtime with the signed-in session, so an
 * unauthenticated visitor is sent to the sign-in page.
 */
export default function AdminAccountsPage() {
  return <AccountsApp />;
}
