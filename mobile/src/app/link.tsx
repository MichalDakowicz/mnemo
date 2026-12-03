import { useLocalSearchParams } from 'expo-router';

import { Screen } from '@/components/layout/Screen';
import { PageHeader } from '@/components/ui/PageHeader';
import { LinkApprove } from '@/features/links/LinkApprove';

// mnemo://link?code=XXXX-XXXX — where Matro sends you to approve a link. Signed out, the AuthGate shows
// sign-in first and this route is still the current one afterwards.
export default function LinkRoute() {
  const { code } = useLocalSearchParams<{ code?: string }>();
  const value = typeof code === 'string' ? code : null;
  return (
    <Screen contentStyle={{ gap: 4 }}>
      <PageHeader title="Link Matro" subtitle="Connect Matro to your Mnemo account" />
      <LinkApprove key={value ?? ''} initialCode={value} />
    </Screen>
  );
}
