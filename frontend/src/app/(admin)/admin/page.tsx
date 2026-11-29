import type { Metadata } from 'next';
import { HomeApp } from '@/components/admin/home/HomeApp';

export const metadata: Metadata = {
  title: 'Home',
  robots: { index: false, follow: false, nocache: true },
};

/**
 * `/admin/` itself: Home — what needs the person now, their most-used pages and their
 * apps. Signed out, it sends them to sign in; with only My HR, on to My HR.
 */
export default function AdminIndexPage() {
  return <HomeApp />;
}
