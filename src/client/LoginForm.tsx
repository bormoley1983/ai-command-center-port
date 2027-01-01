/**
 * Login form (F1): username + masked password, submitted to the session
 * endpoint with the double-submit CSRF header (read from the acc_csrf
 * cookie by auth.ts). Failures show the server's generic message (no
 * account-existence signal); the password field is cleared after a
 * successful sign-in.
 */
import { useState, type FormEvent, type JSX } from 'react';
import { login } from './auth.js';

interface LoginFormProps {
  /** Called after a successful sign-in so the shell re-probes the session. */
  onSignedIn: () => void;
}

export function LoginForm({ onSignedIn }: LoginFormProps): JSX.Element {
  const [username, setUsername] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await login(username, secret);
      if (result.ok) {
        setSecret('');
        onSignedIn();
      } else {
        setError(result.message ?? 'Sign-in failed');
      }
    } catch {
      // Last-resort guard: login() already converts fetch rejections
      // into failed results, but the busy state must never stick even
      // if something upstream throws (F1 review finding 4).
      setError('Sign-in failed. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="login-form" data-testid="login-form" onSubmit={(event) => void submit(event)}>
      <h2>Sign in</h2>
      <label>
        Username
        <input
          name="username"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          autoComplete="username"
          required
          data-testid="login-username"
        />
      </label>
      <label>
        Password
        <input
          type="password"
          name="password"
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          autoComplete="current-password"
          required
          data-testid="login-password"
        />
      </label>
      {error !== null && (
        <p role="alert" data-testid="login-error">
          {error}
        </p>
      )}
      <span className="visually-hidden" role="status">
        {busy ? 'Signing in…' : ''}
      </span>
      <button type="submit" disabled={busy} data-testid="login-submit">
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
