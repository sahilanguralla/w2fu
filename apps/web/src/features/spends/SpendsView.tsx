import ReceiptLongOutlinedIcon from '@mui/icons-material/ReceiptLongOutlined';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import React from 'react';
import type { OwnerLabels } from '../../api/client';

export interface SpendsViewProps {
  ownerLabels: OwnerLabels;
  onNavigateIntegrations: () => void;
  onUnauthorized?: () => void;
}

export default function SpendsView({
  ownerLabels,
  onNavigateIntegrations,
  onUnauthorized: _onUnauthorized,
}: SpendsViewProps) {
  return (
    <Paper data-testid="spends-view" sx={{ p: 3, minWidth: 0 }}>
      <Stack spacing={1.5} sx={{ alignItems: 'flex-start' }}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <ReceiptLongOutlinedIcon color="primary" />
          <Typography variant="h6" component="h2">
            Spends
          </Typography>
        </Stack>
        <Typography variant="body2" color="text.secondary">
          Household spending analytics for {ownerLabels.user}, {ownerLabels.spouse}, and{' '}
          {ownerLabels.joint} accounts. Connect SimpleFIN and Actual Budget rules in Settings to
          categorize transactions automatically.
        </Typography>
        <Button
          type="button"
          variant="outlined"
          size="small"
          startIcon={<SettingsOutlinedIcon />}
          onClick={onNavigateIntegrations}
        >
          Manage Connections
        </Button>
      </Stack>
    </Paper>
  );
}
