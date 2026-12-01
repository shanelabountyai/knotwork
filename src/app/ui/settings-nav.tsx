'use client';
// PRD DUX-3 (D-202): the template's settings pages sit behind one "Settings" link in the top bar. On the settings
// index and on every page under /o/<org>/settings this row of links shows under the bar (the layout passes the links
// the viewer may open). The template's pages themselves are unchanged.
import { usePathname } from 'next/navigation';
import { NavLink } from './nav-link';

export type SettingsLink = { href: string; text: string; about: string };

/** `at`: the layout renders this twice; 'top' shows the row above a settings page, 'index' the list under the index's heading. */
export function SettingsNav({ base, links, at }: { base: string; links: SettingsLink[]; at: 'top' | 'index' }) {
  const path = usePathname();
  if (path === null || !(path === `${base}/settings` || path.startsWith(`${base}/settings/`))) return null;
  const index = path === `${base}/settings`;
  if (index !== (at === 'index')) return null;
  return (
    <nav aria-label="Settings" className={index ? 'kw-settings kw-settings-index' : 'kw-settings'}>
      <ul>
        {links.map((l) => (
          <li key={l.href}>
            <NavLink href={l.href}>{l.text}</NavLink>
            {index && <small>{l.about}</small>}
          </li>
        ))}
      </ul>
    </nav>
  );
}
