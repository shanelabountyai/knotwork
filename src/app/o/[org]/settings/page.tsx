import { requireOrg } from '@/core/authz/guards';

export const metadata = { title: 'Settings' };

// PRD DUX-3 (D-202): the settings index. The links (the template's settings pages the viewer may open, with a line on
// each) are the layout's SettingsNav, shown above this page; this page adds only the heading.
export default async function Settings({ params }: { params: Promise<{ org: string }> }) {
  await requireOrg((await params).org);
  return (
    <main>
      <h1>Settings</h1>
      <p className="kw-lede">The workspace&apos;s own settings: who is in it, sign-in and security, and taking your data out. The wedding itself is under Wedding.</p>
    </main>
  );
}
