import { useState } from 'react';

import { Pill } from '@/components/ui/Pill';
import { Text } from '@/components/ui/Text';
import { useAppLinks } from '@/features/links/useAppLinks';
import { ConfirmDialog } from '@/features/title/ConfirmDialog';
import { linkDates, linkTitle, type AppLink } from '@/lib/appLink';
import { colors } from '@/theme/colors';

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
    } catch {
      setFailed(true);
    }
    setPending(null);
  };

  return (
    <SettingsSection title="Linked apps" hint="Apps allowed to read your ratings and watchlist and add ratings and watches">
      {error ? <SettingRow label="Could not load linked apps" hint="Try again in a moment." /> : null}
      {!error && loading ? <SettingRow label="Loading…" /> : null}
      {!error && !loading && links.length === 0 ? (
        <SettingRow label="No linked apps" hint="Link from Matro's account settings." />
      ) : null}
      {links.map((l) => (
        <SettingRow key={l.id} label={linkTitle(l)} hint={linkDates(l)}>
          <Pill label="Revoke" onPress={() => setPending(l)} />
        </SettingRow>
      ))}
      {failed ? (
        <SettingRow
          label="Could not revoke the link"
          hint={<Text accessibilityRole="alert" style={{ fontSize: 12, color: colors.warn }}>Nothing changed. Try again.</Text>}
        />
      ) : null}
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
