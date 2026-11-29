import type { Metadata } from 'next';
import { AdminForgotPassword } from '@/components/admin/AdminForgotPassword';

export const metadata: Metadata = {
  title: 'Reset your password',
  robots: { index: false, follow: false, nocache: true },
};

/**
 * Forgotten password for a JMK account: an emailed code, then a new password that works
 * on the website and in both phone apps.
 */
export default function AdminForgotPasswordPage() {
  return <AdminForgotPassword />;
}
