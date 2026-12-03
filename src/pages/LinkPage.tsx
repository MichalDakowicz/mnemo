import '@/features/links/links.css';
import { useSearchParams } from 'react-router-dom';

import { LinkApprove } from '@/features/links/LinkApprove';

// /link?code=XXXX-XXXX — where Matro sends you to approve a link. Signed-out visitors meet the AuthGate first
// and land back here with the same URL.
export function LinkPage() {
  const [params] = useSearchParams();
  const code = params.get('code');
  return (
    <div className="link-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Link Matro</h1>
          <p className="page-sub">Connect Matro to your Mnemo account</p>
        </div>
      </div>
      <LinkApprove key={code ?? ''} initialCode={code} />
    </div>
  );
}
