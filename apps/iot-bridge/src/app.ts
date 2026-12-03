import express, { type Express } from 'express';
import { z } from 'zod';
import { safeEqual, type Logger } from '@zk-sla/shared-utils';
import type { AvailabilityTracker } from './availability.js';
import { THING_NAME, type IotRegistry } from './registry.js';

const kinds = ['ecg', 'cgm', 'temperature', 'spo2', 'blood_pressure', 'camera'] as const;

const provisionSchema = z.object({
  thingName: z.string().regex(THING_NAME),
  agreementId: z.string().min(1),
  kind: z.enum(kinds),
});

const slaSchema = z.object({
  agreementId: z.string().min(1),
  samplingHz: z.number().positive().optional(),
  maxLatencyMs: z.number().int().positive(),
  maxIntervalSec: z.number().int().positive(),
});

export interface ThingStore {
  save(t: {
    _id: string;
    agreementId: string;
    kind: (typeof kinds)[number];
    certificateArn: string;
  }): Promise<void>;
  remove(thingName: string): Promise<void>;
  byAgreement(agreementId: string): Promise<Array<{ _id: string }>>;
}

export interface BridgeDeps {
  apiKey: string;
  registry: IotRegistry;
  things: ThingStore;
  availability: AvailabilityTracker;
  logger: Logger;
  now?: () => number;
}

export function createBridgeApp(deps: BridgeDeps): Express {
  const now = deps.now ?? Date.now;
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));
  app.get('/healthz', (_req, res) => void res.json({ status: 'ok' }));

  app.use('/iot', (req, res, next) => {
    const presented = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
    if (!safeEqual(deps.apiKey, presented)) return void res.status(401).json({ error: 'unauthorised' });
    next();
  });

  // Provision a device: the certificate and private key are returned once and never stored.
  app.post('/iot/things', async (req, res) => {
    const parsed = provisionSchema.safeParse(req.body);
    if (!parsed.success)
      return void res.status(400).json({ error: 'invalid request', issues: parsed.error.issues });
    try {
      const thing = await deps.registry.provision(parsed.data);
      await deps.things.save({
        _id: thing.thingName,
        agreementId: parsed.data.agreementId,
        kind: parsed.data.kind,
        certificateArn: thing.certificateArn,
      });
      res.status(201).json(thing);
    } catch (err) {
      deps.logger.error({ err }, 'provisioning failed');
      res.status(502).json({ error: 'aws iot provisioning failed' });
    }
  });

  app.delete('/iot/things/:thingName', async (req, res) => {
    if (!THING_NAME.test(req.params.thingName))
      return void res.status(400).json({ error: 'invalid thing name' });
    try {
      const out = await deps.registry.decommission(req.params.thingName);
      await deps.things.remove(req.params.thingName);
      res.json(out);
    } catch (err) {
      deps.logger.error({ err }, 'decommissioning failed');
      res.status(502).json({ error: 'aws iot decommissioning failed' });
    }
  });

  app.put('/iot/things/:thingName/sla', async (req, res) => {
    const parsed = slaSchema.safeParse(req.body);
    if (!parsed.success || !THING_NAME.test(req.params.thingName))
      return void res.status(400).json({ error: 'invalid request' });
    try {
      await deps.registry.configureSla(req.params.thingName, parsed.data);
      res.status(202).json({ thingName: req.params.thingName, desired: parsed.data });
    } catch (err) {
      deps.logger.error({ err }, 'shadow update failed');
      res.status(502).json({ error: 'device shadow update failed' });
    }
  });

  // Connection availability per device over a window, from AWS IoT lifecycle events.
  app.get('/iot/availability', async (req, res) => {
    const q = z
      .object({
        agreementId: z.string().min(1),
        from: z.coerce.number().int().nonnegative(),
        to: z.coerce.number().int().positive().optional(),
      })
      .safeParse(req.query);
    if (!q.success) return void res.status(400).json({ error: 'agreementId and from are required' });
    const to = q.data.to ?? now();
    if (to <= q.data.from) return void res.status(400).json({ error: 'empty window' });
    const things = await deps.things.byAgreement(q.data.agreementId);
    const devices = things.map((t) => ({
      thingName: t._id,
      availabilityBp: deps.availability.availabilityBp(t._id, q.data.from, to),
    }));
    const mean = devices.length
      ? Math.floor(devices.reduce((s, d) => s + d.availabilityBp, 0) / devices.length)
      : 0;
    res.json({ agreementId: q.data.agreementId, from: q.data.from, to, meanAvailabilityBp: mean, devices });
  });

  return app;
}
