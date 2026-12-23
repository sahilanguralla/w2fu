import Alert from '@mui/material/Alert';
import Avatar from '@mui/material/Avatar';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import React, { useState } from 'react';
import { type AuthenticatedUser, getErrorMessage, login } from '../../api/client';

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
    <Box
      component="main"
      sx={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        p: 2,
        bgcolor: 'background.default',
      }}
    >
      <Card
        component="section"
        aria-labelledby="login-heading"
        sx={{ width: '100%', maxWidth: 420 }}
      >
        <CardContent sx={{ p: { xs: 3, sm: 4 } }}>
          <Stack spacing={1.5} sx={{ alignItems: 'center', textAlign: 'center', mb: 3 }}>
            <Avatar
              aria-hidden="true"
              variant="rounded"
              sx={{
                width: 48,
                height: 48,
                bgcolor: 'primary.main',
                color: 'primary.contrastText',
                fontWeight: 800,
                fontSize: '1.125rem',
                letterSpacing: '-0.02em',
              }}
            >
              w2
            </Avatar>
            <Typography id="login-heading" variant="h5" component="h1">
              w2fu
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Self-hosted Federal &amp; multi-state quarterly tax and withholding workspace.
            </Typography>
            <Stack
              direction="row"
              spacing={1}
              useFlexGap
              sx={{ justifyContent: 'center', flexWrap: 'wrap' }}
            >
              <Chip label="Local-Only Vault" color="info" variant="outlined" />
              <Chip label="PII Masked by Default" color="success" variant="outlined" />
            </Stack>
          </Stack>

          <Box component="form" onSubmit={handleSubmit} noValidate>
            <Stack spacing={2}>
              {initialNotice && !error ? (
                <Alert severity="info" role="status">
                  {initialNotice}
                </Alert>
              ) : null}

              {error ? (
                <Alert severity="error" role="alert">
                  {error}
                </Alert>
              ) : null}

              <TextField
                id="login-username"
                label="Username"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                disabled={submitting}
                required
                fullWidth
                autoFocus
              />

              <TextField
                id="login-password"
                label="Password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={submitting}
                required
                fullWidth
              />

              <Button
                type="submit"
                variant="contained"
                size="large"
                fullWidth
                disabled={submitting}
              >
                {submitting ? 'Signing in...' : 'Sign In'}
              </Button>
            </Stack>
          </Box>
        </CardContent>
      </Card>
    </Box>
  );
}
