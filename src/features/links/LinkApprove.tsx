import { Link } from 'react-router-dom';

import { forgetLinkCode } from '@/features/auth/ReturnTo';
import { LINK_ERROR_COPY, appName, parseServerUrl, scopeWords, type LinkPreview } from '@/lib/appLink';

import { useLinkApprove } from './useLinkApprove';

function Asking({ preview }: { preview: LinkPreview }) {
  const server = parseServerUrl(preview.serverUrl);
  const name = appName(preview.app);
  return (
    <div className="link-ask">
      <p className="link-big">{name} wants to link to your account</p>
      <dl className="link-facts">
        <dt>Server</dt>
        <dd className="mono">{server ? server.host : 'Not given'}</dd>
        {preview.label ? (<><dt>Name</dt><dd>{preview.label}</dd></>) : null}
        <dt>It will be able to</dt>
        <dd>
          <ul>{scopeWords(preview.scopes).map((w) => <li key={w}>{w}</li>)}</ul>
        </dd>
      </dl>
      <p className="link-note">Nothing is ever added to your library. Only approve if you started this link yourself in {name}.</p>
    </div>
  );
}

/** Approve a Matro link in two explicit steps: check the code (shows who asks for what), then approve. */
export function LinkApprove({ initialCode }: { initialCode: string | null }) {
  const { input, setInput, code, state, canApprove, check, approve } = useLinkApprove(initialCode);

  if (state.phase === 'done') {
    const { approved } = state;
    const name = appName(approved.app);
    const where = approved.label || parseServerUrl(approved.serverUrl)?.host;
    return (
      <div className="panel link-card" role="status">
        <h2>Linked</h2>
        <p className="link-big">{where ? `Linked to ${name} on ${where}.` : `Linked to ${name}.`}</p>
        <p className="link-note">Go back to {name} to finish. You can revoke the link any time in Settings.</p>
        <div className="link-actions"><Link className="pill" to="/settings">Linked apps</Link></div>
      </div>
    );
  }

  const previewing = state.phase === 'preview' || state.phase === 'approving';
  const checking = state.phase === 'checking';
  return (
    <form className="panel link-card" onSubmit={(e) => { e.preventDefault(); check(); }}>
      <h2>Link code</h2>
      <label className="sr" htmlFor="link-code">Link code</label>
      <input
        id="link-code"
        className="link-code mono"
        value={input}
        onChange={(e) => setInput(e.target.value)}
        placeholder="XXXX-XXXX"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        disabled={state.phase === 'approving'}
        aria-invalid={input.length > 0 && !code}
      />
      {!input && state.phase === 'idle' ? <p className="link-note">Matro shows this code in its account settings. Type it here.</p> : null}
      {previewing ? <Asking preview={state.preview} /> : null}
      {state.phase === 'error' ? <p className="link-error" role="alert">{LINK_ERROR_COPY[state.kind]}</p> : null}
      <div className="link-actions">
        {previewing ? (
          <button type="button" className="pill primary" disabled={!canApprove} onClick={approve}>
            {state.phase === 'approving' ? 'Approving…' : 'Approve link'}
          </button>
        ) : (
          <button type="submit" className="pill primary" disabled={!code || checking}>{checking ? 'Checking…' : 'Check code'}</button>
        )}
        <Link className="pill" to="/" onClick={forgetLinkCode}>Cancel</Link>
      </div>
    </form>
  );
}
