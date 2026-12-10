import { FormEvent, useEffect, useState } from 'react';

import { ApiError, User, api } from '../api/client';
import { useStore } from '../store/store';

function errorText(error: unknown, ko: boolean) {
  if (error instanceof ApiError) {
    if (error.status === 401) return ko ? '아이디 또는 비밀번호를 확인하세요.' : 'Check your username and password.';
    if (error.status === 422) return ko ? '입력 형식을 확인하세요.' : 'Check the input format.';
    if (typeof error.detail === 'object' && error.detail && 'detail' in error.detail
      && typeof error.detail.detail === 'string') return error.detail.detail;
  }
  return ko ? '요청을 처리하지 못했습니다. 다시 시도하세요.' : 'Request failed. Try again.';
}

export function Login({ onLogin }: { onLogin: (user: User) => void }) {
  const ko = useStore((s) => s.lang) === 'ko';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      onLogin(await api.login(String(form.get('username')).trim().toLowerCase(), String(form.get('password'))));
    } catch (err) {
      setError(errorText(err, ko));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-shell">
      <form className="card account-form login-card" onSubmit={submit}>
        <h1>{ko ? 'TaskFlow 로그인' : 'Sign in to TaskFlow'}</h1>
        <label>
          {ko ? '아이디' : 'Username'}
          <input name="username" autoComplete="username" maxLength={64} required autoFocus />
        </label>
        <label>
          {ko ? '비밀번호' : 'Password'}
          <input name="password" type="password" autoComplete="current-password" maxLength={256} required />
        </label>
        {error && <p role="alert" className="account-error">{error}</p>}
        <button className="btn primary" disabled={busy}>{ko ? '로그인' : 'Sign in'}</button>
      </form>
    </main>
  );
}

export function Account({ user, onSignedOut }: { user: User; onSignedOut: () => void }) {
  const ko = useStore((s) => s.lang) === 'ko';
  const admin = user.role === 'admin';
  const [users, setUsers] = useState<User[]>([]);
  const [resetTarget, setResetTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!admin) return;
    let active = true;
    api.listUsers().then((rows) => { if (active) setUsers(rows); })
      .catch((err) => { if (active) setError(errorText(err, ko)); });
    return () => { active = false; };
  }, [admin, ko]);

  async function submit(action: () => Promise<unknown>, success?: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      if (success) setNotice(success);
    } catch (err) {
      setError(errorText(err, ko));
    } finally {
      setBusy(false);
    }
  }

  function handlePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void submit(async () => {
      await api.changePassword(String(form.get('current')), String(form.get('password')));
      onSignedOut();
    });
  }

  function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const element = event.currentTarget;
    const form = new FormData(element);
    void submit(async () => {
      const created = await api.createUser(
        String(form.get('username')).trim().toLowerCase(), String(form.get('password')),
        form.get('role') === 'admin' ? 'admin' : 'viewer',
      );
      setUsers((rows) => [...rows, created].sort((a, b) => a.username.localeCompare(b.username)));
      element.reset();
    }, ko ? '계정을 생성했습니다.' : 'Account created.');
  }

  function handleReset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!resetTarget) return;
    const form = new FormData(event.currentTarget);
    void submit(async () => {
      await api.resetUserPassword(resetTarget, String(form.get('password')));
      setResetTarget(null);
    }, ko ? '비밀번호를 재설정했습니다.' : 'Password reset.');
  }

  const roleLabel = (role: User['role']) => role === 'admin'
    ? (ko ? '관리자' : 'Administrator') : (ko ? '조회 전용' : 'Viewer');
  const passwordHint = ko ? '12자 이상' : 'At least 12 characters';

  return (
    <div>
      <div className="page-head">
        <h1>{ko ? '계정' : 'Account'}</h1>
        <span className="sub">{user.username} · {roleLabel(user.role)}</span>
        <div className="spacer" />
        <button className="btn" disabled={busy} onClick={() => void submit(async () => {
          await api.logout();
          onSignedOut();
        })}>{ko ? '로그아웃' : 'Sign out'}</button>
      </div>
      <div className="account-page">
        {error && <p role="alert" className="account-error">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        <form className="card account-form" onSubmit={handlePassword}>
          <h2>{ko ? '내 비밀번호 변경' : 'Change your password'}</h2>
          <label>
            {ko ? '현재 비밀번호' : 'Current password'}
            <input name="current" type="password" autoComplete="current-password" maxLength={256} required />
          </label>
          <label>
            {ko ? '새 비밀번호' : 'New password'}
            <input name="password" type="password" autoComplete="new-password"
              minLength={12} maxLength={256} placeholder={passwordHint} required />
          </label>
          <button className="btn primary" disabled={busy}>{ko ? '변경 후 다시 로그인' : 'Change and sign in again'}</button>
        </form>
        {admin && (
          <>
            <form className="card account-form" onSubmit={handleCreate}>
              <h2>{ko ? '사용자 생성' : 'Create user'}</h2>
              <label>
                {ko ? '아이디' : 'Username'}
                <input name="username" autoComplete="off" maxLength={64}
                  pattern="[a-zA-Z0-9][a-zA-Z0-9_.\\-]*" required />
              </label>
              <label>
                {ko ? '권한' : 'Role'}
                <select name="role" defaultValue="viewer">
                  <option value="viewer">{roleLabel('viewer')}</option>
                  <option value="admin">{roleLabel('admin')}</option>
                </select>
              </label>
              <label>
                {ko ? '초기 비밀번호' : 'Initial password'}
                <input name="password" type="password" autoComplete="new-password"
                  minLength={12} maxLength={256} placeholder={passwordHint} required />
              </label>
              <button className="btn primary" disabled={busy}>{ko ? '생성' : 'Create'}</button>
            </form>
            <section className="card account-users">
              <h2>{ko ? '사용자 관리' : 'Manage users'}</h2>
              <table className="tbl">
                <thead>
                  <tr>
                    <th>{ko ? '아이디' : 'Username'}</th><th>{ko ? '권한' : 'Role'}</th>
                    <th>{ko ? '상태' : 'Status'}</th><th>{ko ? '관리' : 'Actions'}</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((row) => (
                    <tr key={row.username}>
                      <td>{row.username}</td><td>{roleLabel(row.role)}</td>
                      <td>{row.active ? (ko ? '활성' : 'Active') : (ko ? '비활성' : 'Disabled')}</td>
                      <td>
                        {row.username !== 'admin' && row.username !== user.username && (
                          <div className="account-actions">
                            <button className="btn sm" disabled={busy} onClick={() => void submit(async () => {
                              const updated = await api.setUserActive(row.username, !row.active);
                              setUsers((rows) => rows.map((item) => item.username === updated.username ? updated : item));
                            })}>
                              {row.active ? (ko ? '비활성화' : 'Disable') : (ko ? '활성화' : 'Enable')}
                            </button>
                            <button className="btn sm" disabled={busy} onClick={() => setResetTarget(row.username)}>
                              {ko ? '비밀번호 재설정' : 'Reset password'}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {resetTarget && (
                <form key={resetTarget} className="account-form" onSubmit={handleReset}>
                  <label>
                    {resetTarget} · {ko ? '새 비밀번호' : 'New password'}
                    <input name="password" type="password" autoComplete="new-password"
                      minLength={12} maxLength={256} placeholder={passwordHint} required />
                  </label>
                  <div className="account-actions">
                    <button className="btn primary" disabled={busy}>{ko ? '재설정' : 'Reset'}</button>
                    <button type="button" className="btn" disabled={busy} onClick={() => setResetTarget(null)}>
                      {ko ? '취소' : 'Cancel'}
                    </button>
                  </div>
                </form>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
