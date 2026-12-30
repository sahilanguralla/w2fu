import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import type { AccountManagementSummary, AccountRecord } from '@w2fu/shared';
import React from 'react';

export interface RemoveAccountDialogProps {
  account: AccountRecord | null;
  summary: AccountManagementSummary | null;
  removing: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
}

export default function RemoveAccountDialog({
  account,
  summary,
  removing,
  error,
  onClose,
  onConfirm,
}: RemoveAccountDialogProps) {
  if (!account) {
    return null;
  }

  const providerCount = summary?.linked_provider_count ?? 0;
  const docCount = summary?.linked_document_count ?? 0;
  const providersLabel = (summary?.linked_providers ?? [])
    .map((p) => (p === 'snaptrade' ? 'SnapTrade' : 'SimpleFIN'))
    .join(', ');

  return (
    <Dialog
      open={Boolean(account)}
      onClose={() => {
        if (!removing) onClose();
      }}
      maxWidth="sm"
      fullWidth
      aria-labelledby="remove-account-dialog-title"
      data-testid="remove-account-dialog"
    >
      <DialogTitle id="remove-account-dialog-title">
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <WarningAmberIcon color="warning" />
          <span>Remove &ldquo;{account.account_label}&rdquo;?</span>
        </Stack>
      </DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2}>
          <Typography variant="body2">
            Removing{' '}
            <Box component="span" sx={{ fontWeight: 700 }}>
              {account.institution} · {account.account_label}
            </Box>
            {account.account_last4 ? ` (****${account.account_last4})` : ''} hides it from your
            active Accounts list and Household Net Worth. You can restore it anytime from{' '}
            <Box component="span" sx={{ fontWeight: 600 }}>
              Show removed
            </Box>
            .
          </Typography>

          <Box
            sx={{
              p: 1.5,
              borderRadius: 1.5,
              border: 1,
              borderColor: 'divider',
              bgcolor: 'action.hover',
            }}
          >
            <Typography variant="caption" sx={{ fontWeight: 700, display: 'block', mb: 0.75 }}>
              What happens to linked data:
            </Typography>
            <Stack component="ul" spacing={0.5} sx={{ m: 0, pl: 2.25 }}>
              <Typography component="li" variant="body2" color="text.secondary">
                {providerCount > 0
                  ? `${providerCount} linked provider feed${providerCount === 1 ? '' : 's'} (${providersLabel}) will be marked Ignored so future syncs will not recreate this account. Restoring re-links them automatically.`
                  : 'No automated provider feeds are linked to this account.'}
              </Typography>
              <Typography component="li" variant="body2" color="text.secondary">
                {docCount > 0
                  ? `${docCount} linked tax document${docCount === 1 ? '' : 's'} will stay intact in Documents with existing tax wrapper rules preserved.`
                  : 'No active tax documents are linked to this account.'}
              </Typography>
              <Typography component="li" variant="body2" color="text.secondary">
                Historical Wealth balance snapshots, holdings, and transactions are preserved and
                hidden until restored.
              </Typography>
            </Stack>
          </Box>

          {error ? <Alert severity="error">{error}</Alert> : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button type="button" onClick={onClose} disabled={removing}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="contained"
          color="error"
          disabled={removing}
          data-testid="confirm-remove-account-btn"
          onClick={() => {
            void onConfirm();
          }}
        >
          {removing ? 'Removing...' : 'Remove Account'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
