import { useState } from 'react';

import { ConfirmDialog } from '@/features/title/ConfirmDialog';
import { useAppLinks } from '@/features/links/useAppLinks';
import { linkDates, linkTitle, type AppLink } from '@/lib/appLink';

import { SettingRow, SettingsSection } from './SettingsSection';

export function LinkedAppsSection() {
  const { links, loading, error, revoke, revoking } = useAppLinks();
  const [pending, setPending] = useState<AppLink | null>(null);
  const [failed, setFailed] = useState(false);

  const confirm = async () => {
    if (!pending) return;
    setFailed(false);
    try {
      await revoke(pending.id);
      setPending(null);
    } catch {
      setFailed(true);
      setPending(null);
    }
  };

  return (
    <SettingsSection id="linked-apps" title="Linked apps" hint="Apps allowed to read your ratings and watchlist and add ratings and watches">
      {error ? <SettingRow label="Could not load linked apps" hint="Try again in a moment." /> : null}
      {!error && loading ? <SettingRow label="Loading…" /> : null}
      {!error && !loading && links.length === 0 ? (
        <SettingRow label="No linked apps" hint="Link from Matro's account settings." />
      ) : null}
      {links.map((l) => (
        <SettingRow key={l.id} label={linkTitle(l)} hint={linkDates(l)}>
          <button type="button" className="pill danger" onClick={() => setPending(l)}>Revoke</button>
        </SettingRow>
      ))}
      {failed ? <SettingRow label="Could not revoke the link" hint={<span role="alert" style={{ color: 'var(--warn)' }}>Nothing changed. Try again.</span>} /> : null}
      <ConfirmDialog
        open={pending !== null}
        title={`Revoke ${pending ? linkTitle(pending) : 'link'}?`}
        description="It stops syncing straight away. To use it again, link it from Matro with a new code."
        confirmLabel="Revoke"
        destructive
        busy={revoking}
        onConfirm={() => void confirm()}
        onCancel={() => setPending(null)}
      />
    </SettingsSection>
  );
}
