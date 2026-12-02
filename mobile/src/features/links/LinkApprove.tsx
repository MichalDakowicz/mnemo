import { useRouter } from 'expo-router';
import { StyleSheet, TextInput, View } from 'react-native';

import { Panel } from '@/components/ui/Panel';
import { Pill } from '@/components/ui/Pill';
import { Text } from '@/components/ui/Text';
import { forgetLinkCode } from '@/features/auth/linkReturn';
import { LINK_ERROR_COPY, appName, parseServerUrl, scopeWords, type LinkPreview } from '@/lib/appLink';
import { colors } from '@/theme/colors';
import { fonts } from '@/theme/fonts';

import { useLinkApprove } from './useLinkApprove';

function Asking({ preview }: { preview: LinkPreview }) {
  const server = parseServerUrl(preview.serverUrl);
  const name = appName(preview.app);
  return (
    <View style={{ gap: 12 }}>
      <Text tracking={-0.035} style={styles.big}>{name} wants to link to your account</Text>
      <Fact label="Server"><Text mono style={styles.fact}>{server ? server.host : 'Not given'}</Text></Fact>
      {preview.label ? <Fact label="Name"><Text style={styles.fact}>{preview.label}</Text></Fact> : null}
      <Fact label="It will be able to">
        {scopeWords(preview.scopes).map((w) => <Text key={w} style={styles.fact}>• {w}</Text>)}
      </Fact>
      <Text style={styles.note}>Nothing is ever added to your library. Only approve if you started this link yourself in {name}.</Text>
    </View>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <View style={{ gap: 3 }}>
      <Text style={styles.factLabel}>{label}</Text>
      {children}
    </View>
  );
}

/** Approve a Matro link in two explicit steps: check the code (shows who asks for what), then approve. */
export function LinkApprove({ initialCode }: { initialCode: string | null }) {
  const router = useRouter();
  const { input, setInput, code, state, canApprove, check, approve } = useLinkApprove(initialCode);

  if (state.phase === 'done') {
    const { approved } = state;
    const name = appName(approved.app);
    const where = approved.label || parseServerUrl(approved.serverUrl)?.host;
    return (
      <Panel title="Linked">
        <View accessibilityRole="alert" style={{ gap: 8 }}>
          <Text tracking={-0.035} style={styles.big}>{where ? `Linked to ${name} on ${where}.` : `Linked to ${name}.`}</Text>
          <Text style={styles.note}>Go back to {name} to finish. You can revoke the link any time in Settings.</Text>
        </View>
        <View style={styles.actions}>
          <Pill label="Linked apps" onPress={() => router.replace('/settings')} />
        </View>
      </Panel>
    );
  }

  const previewing = state.phase === 'preview' || state.phase === 'approving';
  const checking = state.phase === 'checking';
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
        editable={state.phase !== 'approving'}
        returnKeyType="search"
        onSubmitEditing={check} // Done only checks the code; approving is the button below
        selectionColor={colors.primary}
        accessibilityLabel="Link code"
        style={[styles.code, input.length > 0 && !code && styles.codeBad]}
      />
      {!input && state.phase === 'idle' ? <Text style={styles.note}>Matro shows this code in its account settings. Type it here.</Text> : null}
      {previewing ? <Asking preview={state.preview} /> : null}
      {state.phase === 'error' ? (
        <Text accessibilityRole="alert" style={styles.error}>{LINK_ERROR_COPY[state.kind]}</Text>
      ) : null}
      <View style={styles.actions}>
        {previewing ? (
          <Pill variant="primary" label={state.phase === 'approving' ? 'Approving…' : 'Approve link'} disabled={!canApprove} onPress={approve} />
        ) : (
          <Pill variant="primary" label={checking ? 'Checking…' : 'Check code'} disabled={!code || checking} onPress={check} />
        )}
        <Pill label="Cancel" onPress={() => { void forgetLinkCode(); router.replace('/'); }} />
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
  factLabel: { fontSize: 12, color: colors.dim },
  fact: { fontSize: 14, lineHeight: 21 },
  error: { fontSize: 13, lineHeight: 19, color: colors.warn },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
