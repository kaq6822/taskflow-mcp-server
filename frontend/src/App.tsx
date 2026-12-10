import { useEffect, useState } from 'react';

import { AuthStatus, SESSION_EXPIRED, api } from './api/client';

import { RunParamsModal } from './components/RunParamsModal';
import { Sidebar } from './components/Sidebar';
import { Toasts } from './components/Toasts';
import { Topbar } from './components/Topbar';
import { Account, Login } from './screens/Account';
import { Artifacts } from './screens/Artifacts';
import { Audit } from './screens/Audit';
import { Builder } from './screens/Builder';
import { Dashboard } from './screens/Dashboard';
import { JobDetail } from './screens/JobDetail';
import { Logs } from './screens/Logs';
import { McpKeys } from './screens/McpKeys';
import { Monitor } from './screens/Monitor';
import { Screen, useStore } from './store/store';

const screens: Record<Exclude<Screen, 'account'>, () => JSX.Element> = {
  dashboard: Dashboard,
  detail: JobDetail,
  builder: Builder,
  monitor: Monitor,
  logs: Logs,
  artifacts: Artifacts,
  audit: Audit,
  mcp: McpKeys,
};

export function App() {
  const screen = useStore((s) => s.screen);
  const refreshAll = useStore((s) => s.refreshAll);
  const ko = useStore((s) => s.lang) === 'ko';
  const [auth, setAuth] = useState<AuthStatus>();
  const [statusError, setStatusError] = useState(false);
  const [retry, setRetry] = useState(0);
  const canManage = !!auth && (!auth.enabled || auth.user?.role === 'admin');
  const ready = !!auth && (!auth.enabled || !!auth.user);

  useEffect(() => {
    // The design system ships with DAG viz + compact density as the fixed
    // production look. The per-user toggle was a prototype-only feature and
    // is not part of this app.
    document.body.className = 'density-compact viz-dag';
  }, []);

  useEffect(() => {
    let active = true;
    api.authStatus()
      .then((status) => { if (active) setAuth(status); })
      .catch(() => { if (active) setStatusError(true); });
    return () => { active = false; };
  }, [retry]);

  useEffect(() => {
    if (!ready) return;
    useStore.setState({ canManage });
    refreshAll().catch(() => {
      /* initial fetch failure is non-fatal */
    });
  }, [ready, canManage, refreshAll]);

  useEffect(() => {
    if (!auth?.user) return;
    const signedOut = () => window.location.reload();
    const timer = window.setInterval(() => {
      api.authStatus().then((status) => {
        if (!status.user) signedOut();
      }).catch(() => {
        /* a temporary network failure does not end a session */
      });
    }, 30000);
    window.addEventListener(SESSION_EXPIRED, signedOut);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(SESSION_EXPIRED, signedOut);
    };
  }, [auth?.user]);

  useEffect(() => {
    if (!ready) return;
    const refresh = () => {
      if (document.hidden) return;
      const { screen, refreshRuns, refreshAudit } = useStore.getState();
      if (screen === 'detail' || screen === 'dashboard' || screen === 'monitor') {
        refreshRuns().catch(() => {});
      }
      if (screen === 'audit') refreshAudit().catch(() => {});
    };
    const timer = window.setInterval(refresh, 10_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [ready]);

  if (!auth) {
    return (
      <main className="auth-shell">
        {statusError ? (
          <div className="card account-form">
            <p role="alert">{ko ? '서버에 연결할 수 없습니다.' : 'Could not connect to the server.'}</p>
            <button className="btn" onClick={() => { setStatusError(false); setRetry(retry + 1); }}>
              {ko ? '다시 시도' : 'Retry'}
            </button>
          </div>
        ) : <p role="status">{ko ? '연결 중…' : 'Connecting…'}</p>}
      </main>
    );
  }
  if (auth.enabled && !auth.user) {
    return <Login onLogin={(user) => setAuth({ enabled: true, user })} />;
  }

  const showAccount = screen === 'account' && !!auth.user;
  const currentScreen = screen === 'account' || (!canManage && (screen === 'mcp' || screen === 'builder'))
    ? 'dashboard' : screen;
  const Current = screens[currentScreen];
  return (
    <div className="app">
      <Sidebar username={auth.user?.username} />
      <div className="main">
        <Topbar />
        <div className="content">
          {showAccount && auth.user
            ? <Account user={auth.user} onSignedOut={() => window.location.reload()} />
            : <Current />}
        </div>
      </div>
      {canManage && <RunParamsModal />}
      <Toasts />
    </div>
  );
}
