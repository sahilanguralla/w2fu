import React, { useState } from 'react';
import { type AuthenticatedUser, getErrorMessage, login } from '../api';

export interface LoginViewProps {
  initialNotice?: string;
  onAuthenticated: (user: AuthenticatedUser) => void;
}

export default function LoginView({ initialNotice = '', onAuthenticated }: LoginViewProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setError('Username and password are required.');
      return;
    }

    setSubmitting(true);
    setError('');
    try {
      const user = await login(trimmedUser, password);
      setPassword('');
      onAuthenticated(user);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Sign in failed.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="centered-screen">
      <section className="login-card ui segment" aria-labelledby="login-heading">
        <div className="login-header">
          <div className="brand-mark" aria-hidden="true">
            w2
          </div>
          <h1 id="login-heading" className="login-title">
            w2fu
          </h1>
          <p className="login-subtitle">
            Self-hosted Federal &amp; multi-state quarterly tax and withholding workspace.
          </p>
          <div className="doc-item-badges">
            <span className="badge badge-info ui small label">Local-Only Vault</span>
            <span className="badge badge-extracted ui small label">PII Masked by Default</span>
          </div>
        </div>

        <form className="form-stack ui form" onSubmit={handleSubmit} noValidate>
          {initialNotice && !error ? (
            <div className="alert alert-info" role="status">
              <span>{initialNotice}</span>
            </div>
          ) : null}

          {error ? (
            <div className="alert alert-error" role="alert">
              <span>{error}</span>
            </div>
          ) : null}

          <div className="field-group">
            <label className="field-label" htmlFor="login-username">
              Username
            </label>
            <input
              id="login-username"
              className="text-input"
              type="text"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              disabled={submitting}
              required
            />
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="login-password">
              Password
            </label>
            <input
              id="login-password"
              className="text-input"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={submitting}
              required
            />
          </div>

          <button type="submit" className="btn btn-primary btn-full" disabled={submitting}>
            {submitting ? 'Signing in...' : 'Sign In'}
          </button>
        </form>
      </section>
    </main>
  );
}
