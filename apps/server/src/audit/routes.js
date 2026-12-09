import { Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth/middleware.js';
import { parse } from '../http/errors.js';

const listQuery = z.object({
  incident: z.coerce.number().int().positive().optional(),
  type: z
    .string()
    .regex(/^[a-z_.]{1,60}$/)
    .optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// Read-only on purpose: there is no route that changes or removes an audit record.
export function auditRouter({ audit, storage }) {
  const router = Router();

  router.get('/', async (req, res) => {
    res.json(await audit.list(parse(listQuery, req.query)));
  });

  router.get('/verify', async (req, res) => {
    res.json(await audit.verify());
  });

  // Verifies the SHA-256 chain and exports a point-in-time snapshot to Azure Blob Storage.
  router.post('/archive', requireRole('responder'), async (req, res) => {
    const verification = await audit.verify();
    const records = await audit.list({ limit: 500 });
    const archive = storage
      ? await storage.archiveAuditSnapshot({ verification, records })
      : { skipped: true, reason: 'storage archiver not configured' };
    res.json({ verification, archive });
  });

  return router;
}
