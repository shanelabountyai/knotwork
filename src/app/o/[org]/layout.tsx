import Link from 'next/link';
import { can } from '@/core/authz/permissions';
import { requireOrg } from '@/core/authz/guards';
import { db } from '@/core/db';
import { Mark } from '@/app/ui/kw';
import { SettingsIndex, SettingsNav } from '@/app/ui/settings-nav';

// Navigation only. Layouts do not re-run on every navigation, so each page calls requireOrg itself.
// The top bar (docs/DESIGN_SYSTEM.md): the mark, the workspace's name, Home, Wedding, Members, Settings and Account.
// The template's settings pages are one "Settings" link (DUX-3, D-202) with their own row under the bar (SettingsNav).
// One workspace <nav>: the wedding's own tabs are in each page (WeddingNav in wedding/bits.tsx).
export default async function OrgLayout({ children, params }: { children: React.ReactNode; params: Promise<{ org: string }> }) {
  const ctx = await requireOrg((await params).org);
  const org = await db.org.findUniqueOrThrow({ where: { id: ctx.orgId }, select: { name: true } });
  const base = `/o/${ctx.slug}`;
  const settings = [
    { href: `${base}/settings/members`, text: 'Members', about: 'Who is in this workspace, and their roles.' },
    ...(can(ctx.role, 'audit.read') ? [{ href: `${base}/settings/audit`, text: 'Audit log', about: 'Every sign-in and change, as the template records it.' }, { href: `${base}/settings/security`, text: 'Security', about: 'Sign-in rules, sessions and spending limits.' }] : []),
    ...(ctx.role === 'owner' ? [{ href: `${base}/settings/sso`, text: 'SSO', about: 'Sign in through a company identity provider.' }] : []), // sso
    ...(can(ctx.role, 'apikeys.manage') ? [{ href: `${base}/settings/apikeys`, text: 'API keys', about: 'Keys for programs that read this workspace.' }] : []), // apikeys
    ...(can(ctx.role, 'org.delete') ? [{ href: `${base}/settings/danger`, text: 'Export or delete', about: 'Take a copy of everything, or delete the workspace.' }] : []),
    { href: '/onboarding', text: 'Your orgs', about: 'Your other workspaces, or start a new one.' },
    { href: '/account/security', text: 'Account', about: 'Your sign-in, your second factor and your sessions.' },
  ];
  return (
    <>
      <a className="skip" href="#content">Skip to content</a>
      <header className="kw-top">
      <nav aria-label="Workspace">
        <div className="kw-top-in">
          <Link className="kw-brand" href={base}><Mark />Knotwork</Link>
          <strong className="kw-org">{org.name}</strong>
          <div className="kw-account">
            <Link href={base}>Home</Link>
            <Link href={`${base}/wedding/schedule`}>Wedding</Link>
            <Link href={`${base}/settings/members`}>Members</Link>
            <Link href={`${base}/settings`}>Settings</Link>
            <Link href="/account/security">Account</Link>
          </div>
        </div>
      </nav>
      </header>
      <SettingsNav base={base} links={settings} />
      <div id="content" tabIndex={-1}>
        {/* On the settings index the page's heading and the list share one <main> (D-210); elsewhere children pass through. */}
        <SettingsIndex base={base} links={settings}>{children}</SettingsIndex>
      </div>
    </>
  );
}
