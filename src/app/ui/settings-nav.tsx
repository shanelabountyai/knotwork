'use client';
// PRD DUX-3 (D-202): the template's settings pages sit behind one "Settings" link in the top bar. On the settings
// index and on every page under /o/<org>/settings this row of links shows under the bar (the layout passes the links
// the viewer may open). The template's pages themselves are unchanged.
import type { ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { NavLink } from './nav-link';

export type SettingsLink = { href: string; text: string; about: string };

const where = (path: string | null, base: string) =>
  path === null || !(path === `${base}/settings` || path.startsWith(`${base}/settings/`)) ? null : path === `${base}/settings` ? 'index' : 'page';

/** The row of settings links above a settings page (not on the index, which lists them in its own body). */
export function SettingsNav({ base, links }: { base: string; links: SettingsLink[] }) {
  if (where(usePathname(), base) !== 'page') return null;
  return (
    <nav aria-label="Settings" className="kw-settings">
      <ul>
        {links.map((l) => <li key={l.href}><NavLink href={l.href}>{l.text}</NavLink></li>)}
      </ul>
    </nav>
  );
}

/**
 * The settings index's frame (post-merge review of #12, D-210): on `/o/<org>/settings` the page's heading and the list of
 * settings pages share one `<main>`, so a screen reader that jumps to the main landmark finds the links; each link is
 * described by its line. On any other path the page's own content passes through unchanged.
 */
export function SettingsIndex({ base, links, children }: { base: string; links: SettingsLink[]; children: ReactNode }) {
  if (where(usePathname(), base) !== 'index') return <>{children}</>;
  return (
    <main>
      {children}
      <nav aria-label="Settings" className="kw-settings kw-settings-index">
        <ul>
          {links.map((l, n) => (
            <li key={l.href}>
              <Link href={l.href} aria-describedby={`settings-about-${n}`}>{l.text}</Link>
              <small id={`settings-about-${n}`}>{l.about}</small>
            </li>
          ))}
        </ul>
      </nav>
    </main>
  );
}
