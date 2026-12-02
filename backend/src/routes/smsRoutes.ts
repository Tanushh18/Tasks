import { Router, type NextFunction, type Request, type Response } from "express";
import { env } from "../config/env";
import * as sms from "../services/smsService";
import { ApiError } from "../utils/ApiError";
import { requireAuth } from "../middleware/auth";
import { asyncHandler } from "../utils/asyncHandler";

/** Phones (the SMS Service Android app): "Authorization: Bearer <SMS_DEVICE_KEY>" plus an X-Device-Id header. */
export const smsGatewayRouter = Router();

function requireDeviceKey(req: Request, _res: Response, next: NextFunction) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!sms.verifyKey(token, env.smsDeviceKey)) return next(ApiError.unauthorized("Bad device key"));
  next();
}
smsGatewayRouter.use(requireDeviceKey);

const deviceId = (req: Request) => String(req.headers["x-device-id"] || "").slice(0, 64);
const hello = (req: Request): sms.DeviceHello => ({
  deviceId: deviceId(req),
  name: String(req.headers["x-device-name"] || ""),
  ready: req.headers["x-device-ready"] !== "0",
  appVersion: String(req.headers["x-app-version"] || ""),
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The longest a phone may be held waiting. The phone asks again straight away, so a message waits at most ~2 seconds. */
const MAX_WAIT_SEC = 25;
const WAIT_STEP_MS = 2000;

smsGatewayRouter.get(
  "/next",
  asyncHandler(async (req, res) => {
    if (!deviceId(req)) throw ApiError.badRequest("X-Device-Id header required");
    // ?wait=25 holds the request open until there is a message (or the time is up): a phone that waits like this needs
    // one request every ~25 seconds instead of one every 3, which is what saves its battery.
    const wait = Math.min(MAX_WAIT_SEC, Math.max(0, Number(req.query.wait) || 0));
    const until = Date.now() + wait * 1000;
    let closed = false;
    req.on("close", () => (closed = true));
    for (;;) {
      const msg = await sms.claimNext(hello(req));
      if (msg) {
        res.set("X-Queue-Pending", String(await sms.relayPendingFor("both")));
        res.json(msg);
        return;
      }
      if (closed || Date.now() + WAIT_STEP_MS > until) break;
      await sleep(WAIT_STEP_MS);
    }
    if (!closed) {
      res.set("X-Queue-Pending", String(await sms.relayPendingFor("both")));
      res.status(204).end();
    }
  })
);

/** Read-only status for the app's screen. */
smsGatewayRouter.get(
  "/status",
  asyncHandler(async (req, res) => {
    if (!deviceId(req)) throw ApiError.badRequest("X-Device-Id header required");
    await sms.touchDevice(hello(req));
    res.json(await sms.statusForDevice(deviceId(req)));
  })
);

smsGatewayRouter.post(
  "/:id/result",
  asyncHandler(async (req, res) => {
    const { status, error } = req.body ?? {};
    if (!["sent", "failed"].includes(status)) throw ApiError.badRequest("Invalid status");
    await sms.reportResult(req.params.id, deviceId(req), status, error);
    res.json({ ok: true });
  })
);

smsGatewayRouter.post(
  "/:id/delivery",
  asyncHandler(async (req, res) => {
    const { status } = req.body ?? {};
    if (!["delivered", "undelivered"].includes(status)) throw ApiError.badRequest("Invalid status");
    await sms.reportDelivery(req.params.id, status);
    res.json({ ok: true });
  })
);

/**
 * The SMS console (the hidden page on the ggnHome website). The ggnHome server calls this with X-Console-Key, so the
 * key never reaches a browser. Wrong keys are slowed down: 10 misses from one address lock it out for 15 minutes.
 */
export const smsConsoleRouter = Router();
const misses = new Map<string, { n: number; until: number }>();

// Stashr manages Shine One SMS with the signed-in admin's We Three login (a Bearer token) instead of the console key.
smsConsoleRouter.use((req, res, next) => {
  if (!/^Bearer\s+/i.test(req.headers.authorization || "")) return next();
  requireAuth(req, res, (err?: unknown) => {
    if (err) return next(err);
    if (!req.isAdmin) return next(ApiError.forbidden("Admin access required"));
    (req as Request & { consoleOk?: boolean }).consoleOk = true;
    next();
  });
});

smsConsoleRouter.use((req, _res, next) => {
  if ((req as Request & { consoleOk?: boolean }).consoleOk) return next();
  const ip = req.ip || "unknown";
  const m = misses.get(ip);
  if (m && m.until > Date.now() && m.n >= 10) return next(ApiError.tooManyRequests("Too many wrong keys. Try again later."));
  if (!sms.verifyKey(req.headers["x-console-key"], env.smsConsoleKey)) {
    const cur = m && m.until > Date.now() ? m : { n: 0, until: Date.now() + 15 * 60 * 1000 };
    cur.n += 1;
    misses.set(ip, cur);
    return next(ApiError.unauthorized("Bad console key"));
  }
  misses.delete(ip);
  next();
});

smsConsoleRouter.get(
  "/overview",
  asyncHandler(async (_req, res) => {
    const [sheets, devices, settings] = await Promise.all([sms.sheetOverview(), sms.deviceList(), sms.getStoredSettings()]);
    res.json({
      settings: { ...settings.toObject(), effective: sms.effective(settings) },
      sheets,
      ...devices,
    });
  })
);

smsConsoleRouter.put(
  "/settings",
  asyncHandler(async (req, res) => {
    const doc = await sms.updateSettings(req.body ?? {});
    res.json({ settings: { ...doc.toObject(), effective: sms.effective(doc) } });
  })
);

smsConsoleRouter.put(
  "/sheets",
  asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    const doc = await sms.saveSheet(b.sheet, { text: typeof b.text === "string" ? b.text : undefined, texts: Array.isArray(b.texts) ? b.texts : undefined, auto: typeof b.auto === "boolean" ? b.auto : undefined, onlyNew: !!b.onlyNew });
    res.json({ sheet: { sheet: doc.sheet, text: doc.text, texts: sms.textsOf(doc), auto: doc.auto, onlyNewSince: doc.onlyNewSince } });
  })
);

smsConsoleRouter.patch(
  "/devices/:deviceId",
  asyncHandler(async (req, res) => {
    await sms.updateDevice(req.params.deviceId, req.body ?? {});
    res.json({ ok: true });
  })
);

smsConsoleRouter.delete(
  "/devices/:deviceId",
  asyncHandler(async (req, res) => {
    const { SmsDevice } = await import("../models/SmsDevice");
    await SmsDevice.deleteOne({ deviceId: req.params.deviceId });
    res.json({ ok: true });
  })
);

smsConsoleRouter.get(
  "/log",
  asyncHandler(async (req, res) => {
    res.json({ rows: await sms.recentLog(Number(req.query.limit) || 100) });
  })
);

smsConsoleRouter.post(
  "/test",
  asyncHandler(async (req, res) => {
    const id = await sms.queueTest(String(req.body?.phoneNumber ?? ""), String(req.body?.message ?? ""));
    res.json({ ok: true, id });
  })
);

/**
 * The websites' door (ggnHome, Shine One...): "Authorization: Bearer <that website's relay key>". They hand over an SMS here and
 * ask what became of it; they never talk to the phones. Keys are set in SMS_RELAY_KEYS ("ggnhome=...,shine=...").
 */
export const smsRelayRouter = Router();
const relayHits = new Map<string, { n: number; until: number }>();
const RELAY_PER_MINUTE = 120;

smsRelayRouter.use((req, _res, next) => {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const service = Object.keys(env.smsRelayKeys).find((name) => sms.verifyKey(token, env.smsRelayKeys[name]));
  if (!service) return next(ApiError.unauthorized("Bad relay key"));
  (req as Request & { relayService?: string }).relayService = service;
  // A website that goes wild (a bug, or a stolen key) cannot flood the phones.
  const hit = relayHits.get(service);
  const cur = hit && hit.until > Date.now() ? hit : { n: 0, until: Date.now() + 60 * 1000 };
  cur.n += 1;
  relayHits.set(service, cur);
  if (cur.n > RELAY_PER_MINUTE) return next(ApiError.tooManyRequests("Too many messages. Slow down."));
  next();
});
const relayService = (req: Request) => (req as Request & { relayService?: string }).relayService as string;

smsRelayRouter.post(
  "/send",
  asyncHandler(async (req, res) => {
    const out = await sms.queueRelay(relayService(req), req.body ?? {});
    res.status(202).json(out);
  })
);

smsRelayRouter.get(
  "/health",
  asyncHandler(async (req, res) => {
    res.json(await sms.relayHealth(relayService(req)));
  })
);

smsRelayRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    res.json(await sms.relayStatus(relayService(req), req.params.id));
  })
);
