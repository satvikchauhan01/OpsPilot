import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { HttpError, parse } from '../http/errors.js';
import { logger } from '../logger.js';
import { alertmanagerPayload } from './normalize.js';
import { azureMonitorPayload, azureToAlertmanagerPayload } from './azure.js';

export function webhookRouter({ incidents, config }) {
  const router = Router();

  router.post('/alertmanager', async (req, res) => {
    if (!hasToken(req, config.webhookToken)) {
      logger.warn({ ip: req.ip }, 'rejected an Alertmanager webhook with a missing or wrong token');
      throw new HttpError(401, 'invalid webhook token');
    }

    const payload = parse(alertmanagerPayload, req.body);
    const summary = await incidents.ingest(payload);
    logger.debug(summary, 'alerts ingested');
    res.json(summary);
  });

  // Azure Monitor Action Groups send Common Alert Schema payloads and pass the shared
  // webhook secret via query parameter (?token=) or Authorization: Bearer.
  router.post('/azure-monitor', async (req, res) => {
    if (!hasToken(req, config.webhookToken, { allowQuery: true })) {
      logger.warn({ ip: req.ip }, 'rejected an Azure Monitor webhook with a missing or wrong token');
      throw new HttpError(401, 'invalid webhook token');
    }

    const payload = parse(azureMonitorPayload, req.body);
    const summary = await incidents.ingest(azureToAlertmanagerPayload(payload));
    logger.info({ alertRule: payload.data.essentials.alertRule, ...summary }, 'azure monitor alert ingested');
    res.json(summary);
  });

  return router;
}

function hasToken(req, expected, { allowQuery = false } = {}) {
  const header = req.get('authorization') ?? '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  const queryToken = allowQuery && typeof req.query?.token === 'string' ? req.query.token : '';
  const raw = bearer || queryToken;
  const given = Buffer.from(raw);
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
