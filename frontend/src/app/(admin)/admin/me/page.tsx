import type { Metadata } from 'next';
import { MyHrApp } from '@/components/admin/me/MyHrApp';

export const metadata: Metadata = {
  title: 'My HR',
  // Restricted area. A leaked admin URL must never reach a search index.
  robots: { index: false, follow: false, nocache: true },
};

/**
 * My HR — the signed-in person's own attendance, leave, requests and payslips, and the
 * approval inbox for everyone who approves.
 *
 * Ships no data. Everything is fetched at runtime with the signed-in session, so an
 * unauthenticated visitor is sent to the sign-in page.
 */
export default function MyHrPage() {
  return <MyHrApp />;
}
