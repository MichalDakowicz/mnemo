import { Link } from 'react-router-dom';

import { LINK_ERROR_COPY } from '@/lib/appLink';

import { useLinkApprove } from './useLinkApprove';

/** Approve a Matro link. The code is shown and explained first; nothing binds until the button is pressed. */
export function LinkApprove({ initialCode }: { initialCode: string | null }) {
  const { input, setInput, code, state, approve } = useLinkApprove(initialCode);

  if (state.phase === 'done') {
    const { approved } = state;
    const app = approved.app === 'matro' ? 'Matro' : approved.app;
    const where = approved.label || approved.serverUrl?.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    return (
      <div className="panel link-card" role="status">
        <h2>Linked</h2>
        <p className="link-big">{where ? `Linked to ${app} on ${where}.` : `Linked to ${app}.`}</p>
        <p className="link-note">Go back to {app} to finish. You can revoke the link any time in Settings.</p>
        <div className="link-actions"><Link className="pill" to="/settings">Linked apps</Link></div>
      </div>
    );
  }

  const busy = state.phase === 'busy';
  return (
    <form className="panel link-card" onSubmit={(e) => { e.preventDefault(); void approve(); }}>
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
        inputMode="text"
        aria-invalid={input.length > 0 && !code}
      />
      {initialCode === null && !input ? <p className="link-note">Matro shows this code in its account settings. Type it here.</p> : null}
      <p className="link-note">
        Approving lets Matro <strong>read your ratings and watchlist</strong> and <strong>add ratings and watches</strong>.
        Nothing is ever added to your library. Only approve a code you started yourself in Matro.
      </p>
      {state.phase === 'error' ? <p className="link-error" role="alert">{LINK_ERROR_COPY[state.kind]}</p> : null}
      <div className="link-actions">
        <button type="submit" className="pill primary" disabled={!code || busy}>{busy ? 'Approving…' : 'Approve link'}</button>
        <Link className="pill" to="/">Cancel</Link>
      </div>
    </form>
  );
}
