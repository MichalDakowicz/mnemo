import { useRouter } from 'expo-router';
import { StyleSheet, TextInput, View } from 'react-native';

import { Panel } from '@/components/ui/Panel';
import { Pill } from '@/components/ui/Pill';
import { Text } from '@/components/ui/Text';
import { LINK_ERROR_COPY } from '@/lib/appLink';
import { colors } from '@/theme/colors';
import { fonts } from '@/theme/fonts';

import { useLinkApprove } from './useLinkApprove';

/** Approve a Matro link. The code is shown and explained first; nothing binds until the button is pressed. */
export function LinkApprove({ initialCode }: { initialCode: string | null }) {
  const router = useRouter();
  const { input, setInput, code, state, approve } = useLinkApprove(initialCode);

  if (state.phase === 'done') {
    const { approved } = state;
    const app = approved.app === 'matro' ? 'Matro' : approved.app;
    const where = approved.label || approved.serverUrl?.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    return (
      <Panel title="Linked">
        <View accessibilityRole="alert" style={{ gap: 8 }}>
          <Text tracking={-0.035} style={styles.big}>{where ? `Linked to ${app} on ${where}.` : `Linked to ${app}.`}</Text>
          <Text style={styles.note}>Go back to {app} to finish. You can revoke the link any time in Settings.</Text>
        </View>
        <View style={styles.actions}>
          <Pill label="Linked apps" onPress={() => router.replace('/settings')} />
        </View>
      </Panel>
    );
  }

  const busy = state.phase === 'busy';
  return (
    <Panel title="Link code">
      <TextInput
        value={input}
        onChangeText={setInput}
        placeholder="XXXX-XXXX"
        placeholderTextColor={colors.placeholder}
        autoCapitalize="characters"
        autoCorrect={false}
        autoComplete="off"
        spellCheck={false}
        maxLength={9}
        returnKeyType="done"
        onSubmitEditing={() => void approve()}
        selectionColor={colors.primary}
        accessibilityLabel="Link code"
        style={[styles.code, input.length > 0 && !code && styles.codeBad]}
      />
      {initialCode === null && !input ? <Text style={styles.note}>Matro shows this code in its account settings. Type it here.</Text> : null}
      <Text style={styles.note}>
        Approving lets Matro <Text style={styles.strong}>read your ratings and watchlist</Text> and{' '}
        <Text style={styles.strong}>add ratings and watches</Text>. Nothing is ever added to your library. Only approve a code you
        started yourself in Matro.
      </Text>
      {state.phase === 'error' ? (
        <Text accessibilityRole="alert" style={styles.error}>{LINK_ERROR_COPY[state.kind]}</Text>
      ) : null}
      <View style={styles.actions}>
        <Pill variant="primary" label={busy ? 'Approving…' : 'Approve link'} disabled={!code || busy} onPress={() => void approve()} />
        <Pill label="Cancel" onPress={() => router.replace('/')} />
      </View>
    </Panel>
  );
}

const styles = StyleSheet.create({
  code: {
    height: 52,
    paddingHorizontal: 20,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.lineStrong,
    backgroundColor: colors.inputFill,
    color: colors.text,
    fontFamily: fonts.mono,
    fontSize: 22,
    letterSpacing: 2.6,
    textAlign: 'center',
  },
  codeBad: { borderColor: colors.warn },
  big: { fontSize: 20, fontWeight: '600' },
  note: { fontSize: 13, lineHeight: 20, color: colors.muted },
  strong: { fontSize: 13, lineHeight: 20, color: colors.text, fontWeight: '500' },
  error: { fontSize: 13, lineHeight: 19, color: colors.warn },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
