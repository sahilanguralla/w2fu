import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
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
import type { DocumentRecord } from '@w2fu/shared';

export interface DeleteDocumentDialogProps {
  document: DocumentRecord | null;
  deleting: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: (doc: DocumentRecord) => void | Promise<void>;
}

export default function DeleteDocumentDialog({
  document,
  deleting,
  error = null,
  onCancel,
  onConfirm,
}: DeleteDocumentDialogProps) {
  const open = Boolean(document);
  const hasNextcloudPath = Boolean(document?.nextcloud_path);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!deleting) {
          onCancel();
        }
      }}
      maxWidth="sm"
      fullWidth
      aria-labelledby="delete-document-dialog-title"
      data-testid="delete-document-dialog"
    >
      <DialogTitle id="delete-document-dialog-title">
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <WarningAmberIcon color="error" />
          <span>Delete Document Permanently?</span>
        </Stack>
      </DialogTitle>
      <DialogContent dividers>
        {document ? (
          <Stack spacing={1.5}>
            <Typography variant="body2">
              Are you sure you want to permanently delete{' '}
              <Box component="span" sx={{ fontWeight: 700, wordBreak: 'break-word' }}>
                {document.original_filename}
              </Box>
              ?
            </Typography>
            <Alert severity="error">
              {hasNextcloudPath
                ? 'This will permanently delete the PDF from both w2fu (including its parsed line items and cached copy) and your Nextcloud storage. If you only want to exclude it from tax calculations while keeping the file in Nextcloud, use Archive instead.'
                : 'This will permanently delete the PDF, its parsed line items, and cached copy from w2fu. This action cannot be undone.'}
            </Alert>
            {document.nextcloud_path ? (
              <Typography
                variant="caption"
                color="text.secondary"
                className="mono-value"
                sx={{ wordBreak: 'break-all' }}
              >
                Nextcloud path: {document.nextcloud_path}
              </Typography>
            ) : null}
            {error ? (
              <Alert severity="error" role="alert" data-testid="delete-document-error">
                {error}
              </Alert>
            ) : null}
          </Stack>
        ) : null}
      </DialogContent>
      <DialogActions sx={{ px: 2.5, py: 1.5 }}>
        <Button type="button" variant="outlined" onClick={onCancel} disabled={deleting}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="contained"
          color="error"
          startIcon={<DeleteOutlinedIcon />}
          disabled={!document || deleting}
          data-testid="confirm-delete-document-btn"
          onClick={() => {
            if (document) {
              void onConfirm(document);
            }
          }}
        >
          {deleting ? 'Deleting...' : 'Delete Permanently'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
