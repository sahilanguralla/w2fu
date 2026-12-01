import { Router } from 'express';
import { NextcloudError } from '../nextcloud-client.js';
import { type AppContext, parsePosInt, readJsonBody, sendJson, wrapAsync } from './context.js';

export function createAutoFilingRouter(ctx: AppContext): Router {
  const router = Router();

  router.post(
    '/api/auto-filing/preview',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res, { allowEmpty: true });
      if (payload === null) return;

      const docIds = payload.doc_ids;
      if (docIds !== undefined && docIds !== null && !Array.isArray(docIds)) {
        sendJson(res, { error: 'doc_ids must be an array' }, 400);
        return;
      }
      const previews = await ctx.autoFiler.previewMoves(
        docIds ? docIds.map((d) => String(d)) : null,
      );
      sendJson(res, { previews });
    }),
  );

  router.post(
    '/api/auto-filing/apply',
    wrapAsync(async (req, res) => {
      const payload = await readJsonBody(req, res);
      if (payload === null) return;

      const docIds = payload.doc_ids;
      if (docIds !== undefined && docIds !== null && !Array.isArray(docIds)) {
        sendJson(res, { error: 'doc_ids must be an array' }, 400);
        return;
      }
      const initiatedBy = req.session?.username || 'user';
      try {
        const result = await ctx.autoFiler.applyMoves(
          docIds ? docIds.map((d) => String(d)) : null,
          { initiatedBy },
        );
        sendJson(res, result);
      } catch (err) {
        if (err instanceof NextcloudError) {
          sendJson(res, { error: err.message }, 502);
          return;
        }
        throw err;
      }
    }),
  );

  router.get(
    '/api/auto-filing/history',
    wrapAsync(async (_req, res) => {
      const logs = await ctx.db.listMoveLogs(100);
      sendJson(res, { moves: logs });
    }),
  );

  router.post(
    '/api/auto-filing/:move_id/undo',
    wrapAsync(async (req, res) => {
      const moveId = parsePosInt(req.params.move_id);
      if (moveId === null) {
        sendJson(res, { error: 'Invalid move ID' }, 400);
        return;
      }
      const initiatedBy = req.session?.username || 'user';
      try {
        const result = await ctx.autoFiler.undoMove(moveId, { initiatedBy });
        sendJson(res, result);
      } catch (err) {
        if (err instanceof NextcloudError) {
          sendJson(res, { error: err.message }, 502);
          return;
        }
        if (err instanceof Error && err.message.startsWith('Move log entry not found')) {
          sendJson(res, { error: 'Move record not found' }, 404);
          return;
        }
        if (err instanceof Error && err.message.startsWith('Document not found')) {
          sendJson(res, { error: err.message }, 404);
          return;
        }
        if (
          err instanceof Error &&
          /cannot be undone|escapes configured tax_path/i.test(err.message)
        ) {
          sendJson(res, { error: err.message }, 400);
          return;
        }
        throw err;
      }
    }),
  );

  return router;
}
