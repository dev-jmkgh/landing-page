import type { AdminArea } from '@/components/admin/AdminNav';
import type { IconName } from '@/components/ui/Icon';

/**
 * Each admin application as Home presents it: its name, a line about it, and its icon.
 * The colour comes from CSS (`[data-area]` in pages.css), so a card and the app it opens
 * are the same colour.
 */
export const AREA_META: Record<Exclude<AdminArea, 'home'>, { title: string; blurb: string; icon: IconName }> = {
  telecalling: { title: 'Telecalling', blurb: 'Leads, calls and follow-ups for the calling team.', icon: 'phone' },
  hr: { title: 'HR management', blurb: 'People, attendance, leave, payroll and approvals.', icon: 'award' },
  records: { title: 'Website', blurb: 'Enquiries and job applications from the website.', icon: 'globe' },
  accounts: { title: 'Administration', blurb: 'Who can sign in, the apps they open and their roles.', icon: 'shield' },
  me: { title: 'My HR', blurb: 'Your own attendance, leave and requests.', icon: 'users' },
};

/** The order the apps appear in on Home. */
export const AREA_ORDER: Array<Exclude<AdminArea, 'home'>> = ['telecalling', 'hr', 'records', 'accounts', 'me'];
