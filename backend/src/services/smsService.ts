import crypto from "node:crypto";
import { DateTime } from "luxon";
import { Lead } from "../models/Lead";
import { SmsDevice } from "../models/SmsDevice";
import { SmsSend } from "../models/SmsSend";
import { SmsSettings } from "../models/SmsSettings";
import { SmsSheet } from "../models/SmsSheet";
import { Types } from "mongoose";
import { ApiError } from "../utils/ApiError";
import { normalizePhone } from "./leadImport";

export const ZONE = "Asia/Kolkata";
export const MAX_ATTEMPTS = 3;
/** A lead a phone claimed but never reported on (phone died mid-send) goes back to the pool after this long. */
const RECLAIM_AFTER_MS = 2 * 60 * 1000;
const ONLINE_WINDOW_MS = 20 * 1000;
const NOT_INTERESTED = /not\s*int[e]?rest/i;

/**
 * No limit is built into this server. dailyLimit / hourlyLimit / gap / lunchQuota are whatever Stashr's SMS sender has
 * saved; a value that was never set (null) means "no limit" (gap: no wait).
 */
export interface EffectiveSettings {
  paused: boolean;
  dailyLimit: number | null;
  hourlyLimit: number | null;
  gapMinSec: number | null;
  gapMaxSec: number | null;
  lunchStart: string;
  lunchEnd: string;
  lunchQuota: number | null;
  nightStart: string;
  nightEnd: string;
  days: number[];
}

/** Only the default sending TIMES live here (not limits). Stashr changes them. */
const TIME_DEFAULTS = {
  lunchStart: "13:00",
  lunchEnd: "14:00",
  nightStart: "21:00",
  nightEnd: "23:00",
  days: [0, 1, 2, 3, 4, 5, 6],
};

/** A saved positive number, or null when none was set. */
const limitOf = (n: unknown): number | null => {
  if (n === null || n === undefined || n === "") return null;
  const v = Number(n);
  return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
};
const hhmm = (v: unknown, fallback: string) => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : fallback);
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

export async function getStoredSettings() {
  return (await SmsSettings.findOneAndUpdate({ key: "shine" }, { $setOnInsert: { key: "shine" } }, { upsert: true, new: true }))!;
}

/** What the engine actually uses: exactly what Stashr saved, with nothing added or capped here. */
export function effective(doc: Awaited<ReturnType<typeof getStoredSettings>>): EffectiveSettings {
  const days = [...new Set((doc.days ?? []).map(Number).filter((d) => d >= 0 && d <= 6))].sort();
  const gapMin = limitOf(doc.gapMinSec);
  const gapMax = limitOf(doc.gapMaxSec);
  return {
    paused: !!doc.paused,
    dailyLimit: limitOf(doc.dailyLimit),
    hourlyLimit: limitOf(doc.hourlyLimit),
    gapMinSec: gapMin,
    gapMaxSec: gapMin !== null && gapMax !== null ? Math.max(gapMin, gapMax) : gapMax,
    lunchQuota: limitOf(doc.lunchQuota),
    lunchStart: hhmm(doc.lunchStart, TIME_DEFAULTS.lunchStart),
    lunchEnd: hhmm(doc.lunchEnd, TIME_DEFAULTS.lunchEnd),
    nightStart: hhmm(doc.nightStart, TIME_DEFAULTS.nightStart),
    nightEnd: hhmm(doc.nightEnd, TIME_DEFAULTS.nightEnd),
    days: days.length ? days : TIME_DEFAULTS.days,
  };
}

export async function updateSettings(input: Record<string, unknown>) {
  const doc = await getStoredSettings();
  if (typeof input.paused === "boolean") doc.paused = input.paused;
  for (const k of ["dailyLimit", "hourlyLimit", "gapMinSec", "gapMaxSec", "lunchQuota"] as const) {
    if (input[k] !== undefined) {
      if (input[k] === null || input[k] === "") {
        doc[k] = null as any; // cleared: no limit
        continue;
      }
      const v = Number(input[k]);
      if (!Number.isFinite(v) || v < 0) throw ApiError.badRequest(`${k} must be a positive number`);
      doc[k] = Math.round(v);
    }
  }
  for (const k of ["lunchStart", "lunchEnd", "nightStart", "nightEnd"] as const) {
    if (input[k] !== undefined) {
      if (typeof input[k] !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input[k] as string)) throw ApiError.badRequest(`${k} must look like 13:00`);
      doc[k] = input[k] as string;
    }
  }
  const win = (a: string, b: string, label: string) => {
    if (minutes(a) >= minutes(b)) throw ApiError.badRequest(`${label} must end after it starts`);
  };
  win(doc.lunchStart, doc.lunchEnd, "The lunch time");
  win(doc.nightStart, doc.nightEnd, "The night time");
  if (minutes(doc.lunchEnd) > minutes(doc.nightStart)) throw ApiError.badRequest("The lunch time must end before the night time starts");
  if (input.days !== undefined) {
    if (!Array.isArray(input.days) || input.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw ApiError.badRequest("days must be numbers 0 (Sun) to 6 (Sat)");
    doc.days = [...new Set(input.days as number[])].sort() as any;
  }
  await doc.save();
  return doc;
}

/** "{name}" becomes the lead's first/full name (or nothing), with tidy spacing. */
export function fillTemplate(text: string, name: string | undefined | null): string {
  const n = String(name ?? "").trim();
  return text
    .replace(/\{name\}/gi, n)
    .replace(/[ \t]+([,.!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export type WindowName = "lunch" | "night";

/** Which sending window "now" falls in (IST), or null when it is outside both or on a day that is switched off. */
export function currentWindow(s: EffectiveSettings, now = DateTime.now().setZone(ZONE)): WindowName | null {
  if (!s.days.includes(now.weekday % 7)) return null;
  const m = now.hour * 60 + now.minute;
  if (m >= minutes(s.lunchStart) && m < minutes(s.lunchEnd) && (s.lunchQuota === null || s.lunchQuota > 0)) return "lunch";
  if (m >= minutes(s.nightStart) && m < minutes(s.nightEnd)) return "night";
  return null;
}

export const dayKeyOf = (now = DateTime.now().setZone(ZONE)) => now.toFormat("yyyy-LL-dd");

export function verifyKey(given: unknown, expected: string): boolean {
  if (!expected) return false;
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const randomGapMs = (s: EffectiveSettings) => {
  const lo = s.gapMinSec ?? s.gapMaxSec ?? 0;
  const hi = s.gapMaxSec ?? lo;
  return (lo + Math.random() * (hi - lo)) * 1000;
};

export interface DeviceHello {
  deviceId: string;
  name?: string;
  ready?: boolean;
  appVersion?: string;
}

export async function touchDevice(h: DeviceHello) {
  return SmsDevice.findOneAndUpdate(
    { deviceId: h.deviceId },
    {
      $set: { lastSeen: new Date(), ready: h.ready !== false, appVersion: (h.appVersion ?? "").slice(0, 20) },
      $setOnInsert: { name: (h.name || "Android phone").slice(0, 60) },
    },
    { upsert: true, new: true }
  );
}

export interface Claimed {
  id: string;
  phoneNumber: string;
  message: string;
  /** "display" = the phone only shows the text (an OTP preview) and does not send it as an SMS. Absent = send it. */
  mode?: "sms" | "display";
}

/** Eligible = in this sheet, not archived, not "Not interested", never texted (or its claim went stale), under 3 tries. */
function eligibleFilter(sheet: { sheet: string; onlyNewSince?: Date | null }, now: Date) {
  const f: Record<string, unknown> = {
    origin: sheet.sheet,
    archived: false,
    status: { $not: NOT_INTERESTED },
    smsAttempts: { $not: { $gte: MAX_ATTEMPTS } },
    $or: [
      { smsState: { $in: ["", null] } },
      { smsState: "sending", smsClaimedAt: { $lt: new Date(now.getTime() - RECLAIM_AFTER_MS) } },
    ],
  };
  if (sheet.onlyNewSince) f.createdAt = { $gte: sheet.onlyNewSince };
  return f;
}

/**
 * The phone polls this. It is given the next message only if it is allowed to send right now: the phone is enabled and
 * assigned to Shine One, we are inside a lunch/night window, and the phone is under its hourly/daily/lunch limits and
 * past its random gap. Returns null otherwise (and the phone just asks again in a few seconds).
 */
export async function claimNext(h: DeviceHello, nowDate = new Date()): Promise<Claimed | null> {
  const device = await touchDevice(h);
  if (!device.enabled || !device.ready) return null;

  // Messages the websites hand us (OTPs...) are urgent: they ignore the windows, the limits, Pause and the random gap.
  const relayed = await claimRelay(device, nowDate);
  if (relayed) return relayed;

  if (device.role === "ggnhome") return null;
  if (device.nextAllowedAt && device.nextAllowedAt > nowDate) return null;

  const settings = effective(await getStoredSettings());
  if (settings.paused) return null;
  const now = DateTime.fromJSDate(nowDate).setZone(ZONE);
  const dayKey = dayKeyOf(now);

  // A console test message goes out at once (still paced by the gap), whatever the window.
  const test = await SmsSend.findOneAndUpdate(
    { kind: "test", status: "pending" },
    { status: "sending", deviceId: device.deviceId, deviceName: device.name, claimedAt: nowDate, dayKey },
    { sort: { createdAt: 1 }, new: true }
  );
  if (test) {
    await SmsDevice.updateOne({ _id: device._id }, { nextAllowedAt: new Date(nowDate.getTime() + randomGapMs(settings)) });
    return { id: String(test._id), phoneNumber: test.phone, message: test.message };
  }

  const window = currentWindow(settings, now);
  if (!window) return null;

  const counted = { deviceId: device.deviceId, kind: "lead", status: { $in: ["sending", "sent"] } };
  const [today, lastHour, lunchToday] = await Promise.all([
    SmsSend.countDocuments({ ...counted, dayKey }),
    SmsSend.countDocuments({ ...counted, claimedAt: { $gt: new Date(nowDate.getTime() - 3600_000) } }),
    SmsSend.countDocuments({ ...counted, dayKey, window: "lunch" }),
  ]);
  if (settings.dailyLimit !== null && today >= settings.dailyLimit) return null;
  if (settings.hourlyLimit !== null && lastHour >= settings.hourlyLimit) return null;
  if (window === "lunch" && settings.lunchQuota !== null && lunchToday >= settings.lunchQuota) return null;

  // Sheets that are switched on and have a message, least recently served first (fair between sheets).
  const sheets = await SmsSheet.find({ auto: true, $or: [{ text: { $ne: "" } }, { "texts.0": { $exists: true } }] }).sort({ lastServedAt: 1, _id: 1 });
  for (const sheet of sheets) {
    for (let tries = 0; tries < 25; tries++) {
      const lead = await Lead.findOneAndUpdate(
        eligibleFilter(sheet, nowDate),
        { smsState: "sending", smsClaimedAt: nowDate },
        { sort: { createdAt: 1, _id: 1 }, new: true }
      );
      if (!lead) break;
      const phone = normalizePhone(lead.phone);
      if (!phone) {
        await Lead.updateOne({ _id: lead._id }, { smsState: "invalid", smsError: "Not a valid mobile number" });
        continue;
      }
      const send = await SmsSend.create({
        kind: "lead",
        leadId: lead._id,
        phone,
        message: fillTemplate(pickText(sheet), lead.name),
        sheet: sheet.sheet,
        deviceId: device.deviceId,
        deviceName: device.name,
        window,
        dayKey,
        status: "sending",
        claimedAt: nowDate,
      });
      await Promise.all([
        SmsSheet.updateOne({ _id: sheet._id }, { lastServedAt: nowDate }),
        SmsDevice.updateOne({ _id: device._id }, { nextAllowedAt: new Date(nowDate.getTime() + randomGapMs(settings)) }),
      ]);
      return { id: String(send._id), phoneNumber: phone, message: send.message };
    }
  }
  return null;
}

/** The phone reports { status: "sent" | "failed", error? }. A failed lead is retried later (up to 3 tries in all). */
export async function reportResult(id: string, deviceId: string, status: "sent" | "failed", error = "") {
  const send = await SmsSend.findById(id);
  if (!send) throw ApiError.notFound("Message not found");
  if (send.status === "sent") return; // a repeated report must not count twice
  const now = new Date();
  const errText = String(error).slice(0, 200);
  // A failed website message goes back in the queue (another phone may take it) while it is still worth sending.
  const retry = send.kind === "relay" && status === "failed" && send.attempts < MAX_ATTEMPTS && !!send.expiresAt && send.expiresAt > now;
  send.status = retry ? "pending" : status;
  send.error = status === "failed" ? errText : "";
  if (status === "sent") {
    send.sentAt = now;
    send.message = ""; // never keep the customer's text
  }
  if (status === "failed" && send.kind === "relay" && !retry) send.message = "";
  await send.save();

  if (send.leadId) {
    if (status === "sent") {
      await Lead.updateOne(
        { _id: send.leadId },
        {
          smsState: "sent",
          smsSentAt: now,
          smsError: "",
          $push: { smsHistory: { $each: [{ at: now, sheet: send.sheet, status: "sent", deviceName: send.deviceName }], $slice: -20 } },
        }
      );
    } else {
      const lead = await Lead.findByIdAndUpdate(send.leadId, { $inc: { smsAttempts: 1 }, smsError: errText }, { new: true });
      const gaveUp = !!lead && (lead.smsAttempts ?? 0) >= MAX_ATTEMPTS;
      await Lead.updateOne({ _id: send.leadId }, { smsState: gaveUp ? "failed" : "", smsClaimedAt: null });
    }
  }
  const dev = await SmsDevice.findOne({ deviceId: deviceId || send.deviceId });
  if (dev) {
    if (status === "sent") {
      dev.sentTotal += 1;
      dev.lastSentAt = now;
    } else {
      dev.failedTotal += 1;
      dev.lastError = errText;
    }
    await dev.save();
  }
}

export async function reportDelivery(id: string, status: "delivered" | "undelivered") {
  const send = await SmsSend.findByIdAndUpdate(id, { delivery: status }, { new: true });
  if (!send) throw ApiError.notFound("Message not found");
  if (send.leadId && status === "delivered") await Lead.updateOne({ _id: send.leadId, smsState: "sent" }, { smsState: "delivered" });
}

// ------------------------------------------------------------------ console ----

/** The messages of a sheet: the list from Stashr when there is one, else the single message. */
export const textsOf = (sheet: { text?: string | null; texts?: string[] | null }) => {
  const list = (sheet.texts ?? []).map((t) => String(t).trim()).filter(Boolean);
  return list.length ? list : sheet.text ? [sheet.text] : [];
};
/** One message, picked at random, for one SMS. */
export const pickText = (sheet: { text?: string | null; texts?: string[] | null }, rnd = Math.random) => {
  const list = textsOf(sheet);
  return list.length ? list[Math.floor(rnd() * list.length)] : "";
};

export async function sheetOverview() {
  const [configs, counts, settingsDoc, devices] = await Promise.all([
    SmsSheet.find({}).lean(),
    Lead.aggregate<{ _id: { sheet: string; state: string }; n: number }>([
      { $match: { archived: false, origin: { $nin: ["", null] } } },
      { $group: { _id: { sheet: "$origin", state: { $ifNull: ["$smsState", ""] } }, n: { $sum: 1 } } },
    ]),
    getStoredSettings(),
    SmsDevice.find({}).lean(),
  ]);
  const settings = effective(settingsDoc);
  const phones = devices.filter((d) => d.enabled && d.role !== "ggnhome").length;
  const cfg = new Map(configs.map((c) => [c.sheet, c]));
  const by = new Map<string, Record<string, number>>();
  for (const c of counts) {
    const row = by.get(c._id.sheet) ?? {};
    row[c._id.state || "unsent"] = (row[c._id.state || "unsent"] ?? 0) + c.n;
    by.set(c._id.sheet, row);
  }
  const names = [...new Set([...by.keys(), ...cfg.keys()])].sort((a, b) => a.localeCompare(b));
  return names.map((name) => {
    const c = cfg.get(name);
    const r = by.get(name) ?? {};
    const total = Object.values(r).reduce((a, b) => a + b, 0);
    const sent = (r.sent ?? 0) + (r.delivered ?? 0);
    const remaining = (r.unsent ?? 0) + (r.sending ?? 0);
    const perDay = settings.dailyLimit === null ? null : Math.max(1, phones) * settings.dailyLimit;
    return {
      sheet: name,
      text: c?.text ?? "",
      texts: c ? textsOf(c) : [],
      auto: !!c?.auto,
      onlyNewSince: c?.onlyNewSince ?? null,
      total,
      sent,
      delivered: r.delivered ?? 0,
      failed: r.failed ?? 0,
      invalid: r.invalid ?? 0,
      remaining,
      etaDays: c?.auto && remaining && perDay ? Math.ceil(remaining / perDay) : null,
    };
  });
}

export async function saveSheet(sheet: string, input: { text?: string; texts?: string[]; auto?: boolean; onlyNew?: boolean }) {
  const name = String(sheet ?? "").trim();
  if (!name) throw ApiError.badRequest("Sheet name is required");
  if (input.text !== undefined && input.text.length > 600) throw ApiError.badRequest("Message is too long (600 characters max)");
  if (input.texts !== undefined) {
    if (!Array.isArray(input.texts) || input.texts.length > 50) throw ApiError.badRequest("Send up to 50 messages");
    if (input.texts.some((t) => typeof t !== "string" || t.trim().length > 600)) throw ApiError.badRequest("Each message must be text of 600 characters or less");
  }
  const doc = (await SmsSheet.findOne({ sheet: name })) ?? new SmsSheet({ sheet: name });
  if (input.text !== undefined) doc.text = input.text.trim();
  if (input.texts !== undefined) {
    const list = input.texts.map((t) => t.trim()).filter(Boolean);
    doc.texts = list as any;
    doc.text = list[0] ?? "";                              // the older console and app still read the first message
  }
  if (input.auto !== undefined) {
    if (input.auto && !textsOf(doc).length) throw ApiError.badRequest("Write the message for this sheet before switching Auto-send on");
    if (input.auto && !doc.auto) doc.onlyNewSince = input.onlyNew ? new Date() : null;
    doc.auto = input.auto;
  }
  await doc.save();
  return doc;
}

export async function deviceList() {
  const settings = effective(await getStoredSettings());
  const dayKey = dayKeyOf();
  const devices = await SmsDevice.find({}).sort({ createdAt: 1 }).lean();
  const today = await SmsSend.aggregate<{ _id: string; n: number }>([
    { $match: { dayKey, kind: "lead", status: { $in: ["sending", "sent"] } } },
    { $group: { _id: "$deviceId", n: { $sum: 1 } } },
  ]);
  const map = new Map(today.map((t) => [t._id, t.n]));
  return {
    limits: settings,
    devices: devices.map((d) => ({
      deviceId: d.deviceId,
      name: d.name,
      role: d.role,
      enabled: d.enabled,
      ready: d.ready,
      online: !!d.lastSeen && Date.now() - d.lastSeen.getTime() < ONLINE_WINDOW_MS,
      lastSeen: d.lastSeen,
      appVersion: d.appVersion,
      sentToday: map.get(d.deviceId) ?? 0,
      sentTotal: d.sentTotal,
      failedTotal: d.failedTotal,
      lastSentAt: d.lastSentAt,
      lastError: d.lastError,
    })),
  };
}

export async function updateDevice(deviceId: string, input: { name?: string; role?: string; enabled?: boolean }) {
  const update: Record<string, unknown> = {};
  if (typeof input.name === "string" && input.name.trim()) update.name = input.name.trim().slice(0, 60);
  if (input.role !== undefined) {
    if (!["shine", "ggnhome", "both"].includes(input.role)) throw ApiError.badRequest("role must be shine, ggnhome or both");
    update.role = input.role;
  }
  if (typeof input.enabled === "boolean") update.enabled = input.enabled;
  const d = await SmsDevice.findOneAndUpdate({ deviceId }, update, { new: true });
  if (!d) throw ApiError.notFound("Device not found");
  return d;
}

export async function recentLog(limit = 100) {
  const rows = await SmsSend.find({}).sort({ createdAt: -1 }).limit(Math.min(500, Math.max(1, limit))).lean();
  return rows.map((r) => ({
    id: String(r._id),
    kind: r.kind,
    phone: r.phone,
    sheet: r.sheet,
    status: r.status,
    delivery: r.delivery,
    window: r.window,
    deviceName: r.deviceName,
    error: r.error,
    createdAt: r.createdAt,
    sentAt: r.sentAt,
  }));
}

export async function queueTest(phone: string, message: string) {
  const p = normalizePhone(phone);
  if (!p) throw ApiError.badRequest("Enter a valid 10-digit mobile number");
  const send = await SmsSend.create({ kind: "test", phone: p, message: (message || "Test message from SMS Service").slice(0, 300), status: "pending", window: "any" });
  return String(send._id);
}

export async function statusForDevice(deviceId: string, now = new Date()) {
  const dev = await SmsDevice.findOne({ deviceId }).lean();
  const settings = effective(await getStoredSettings());
  const dayKey = dayKeyOf();
  const role = dev?.role ?? "both";
  const sentToday = await SmsSend.countDocuments({ deviceId, dayKey, kind: "lead", status: { $in: ["sending", "sent"] } });
  const pending = await Lead.countDocuments({ smsState: { $in: ["", null] }, archived: false, origin: { $in: (await SmsSheet.find({ auto: true }).lean()).map((s) => s.sheet) } });
  const relayPending = await relayPendingFor(role, now);
  const window = currentWindow(settings, DateTime.fromJSDate(now).setZone(ZONE));
  // What the phone needs to decide whether to stay awake: urgent website messages, or leads inside a sending window.
  const leadsOpen = role !== "ggnhome" && !settings.paused && pending > 0;
  const enabled = dev?.enabled ?? true;
  const work = enabled && (relayPending > 0 || (leadsOpen && !!window));
  return {
    role,
    enabled,
    paused: settings.paused,
    window,
    sentToday,
    dailyLimit: settings.dailyLimit,
    pending,
    relayPending,
    work,
    /** Seconds until the next sending window, when leads are waiting for one. The phone can sleep until then (website messages still wake it). */
    wakeInSec: !work && leadsOpen ? secondsToNextWindow(settings, now) : null,
  };
}

/** Seconds from `now` to the start of the next lunch/night window on a day that is switched on, or null when no day is on. */
export function secondsToNextWindow(s: EffectiveSettings, now = new Date()): number | null {
  const start = DateTime.fromJSDate(now).setZone(ZONE);
  let best: number | null = null;
  for (let d = 0; d < 8; d++) {
    const day = start.plus({ days: d }).startOf("day");
    if (!s.days.includes(day.weekday % 7)) continue;
    for (const t of [s.lunchStart, s.nightStart]) {
      const at = day.plus({ minutes: minutes(t) });
      const sec = Math.ceil((at.toMillis() - start.toMillis()) / 1000);
      if (sec > 0 && (best === null || sec < best)) best = sec;
    }
  }
  return best;
}

export type SmsState = "paused" | "sending" | "waiting" | "idle";

/**
 * Read-only numbers for the We Three app's SMS status screen: the consolidated totals, what is happening right now, and
 * one row per sheet that is switched on or has been texted. Everything is changed on the website console, not here.
 */
export async function appSummary(now = new Date()) {
  const [sheets, settingsDoc, sentToday, last] = await Promise.all([
    sheetOverview(),
    getStoredSettings(),
    SmsSend.countDocuments({ kind: "lead", status: "sent", dayKey: dayKeyOf(DateTime.fromJSDate(now).setZone(ZONE)) }),
    Lead.findOne({ smsSentAt: { $ne: null } }).sort({ smsSentAt: -1 }).select("smsSentAt").lean(),
  ]);
  const settings = effective(settingsDoc);
  const shown = sheets.filter((s) => s.auto || s.sent > 0 || s.failed > 0 || s.invalid > 0);
  const sum = (k: "total" | "sent" | "delivered" | "failed" | "invalid" | "remaining") => shown.reduce((a, s) => a + s[k], 0);
  const activeRemaining = shown.filter((s) => s.auto).reduce((a, s) => a + s.remaining, 0);
  const window = currentWindow(settings, DateTime.fromJSDate(now).setZone(ZONE));
  let state: SmsState = "idle";
  if (activeRemaining > 0) state = settings.paused ? "paused" : window ? "sending" : "waiting";
  const etaDays = activeRemaining && settings.dailyLimit ? Math.ceil(activeRemaining / settings.dailyLimit) : null;
  return {
    state,
    window,
    lastSentAt: last?.smsSentAt ?? null,
    etaDays,
    sentToday,
    dailyLimit: settings.dailyLimit,
    lunch: `${settings.lunchStart}–${settings.lunchEnd}`,
    night: `${settings.nightStart}–${settings.nightEnd}`,
    totals: { total: sum("total"), sent: sum("sent"), delivered: sum("delivered"), failed: sum("failed"), invalid: sum("invalid"), remaining: sum("remaining") },
    sheets: shown.map((s) => ({
      sheet: s.sheet,
      auto: s.auto,
      total: s.total,
      sent: s.sent,
      delivered: s.delivered,
      failed: s.failed,
      invalid: s.invalid,
      remaining: s.remaining,
      etaDays: s.etaDays,
    })),
  };
}

// ------------------------------------------------------------------ relay ----
// The websites (ggnHome, Shine One...) do not talk to the phones. They hand their SMS to this server, and the phones send it.

export const RELAY_MIN_TTL_SEC = 30;
export const RELAY_MAX_TTL_SEC = 900;
export const RELAY_DEFAULT_TTL_SEC = 240;
/** A website message a phone claimed but never reported on (phone died mid-send) goes back to the pool after this long. */
const RELAY_RECLAIM_MS = 30 * 1000;
/** A phone seen this recently counts as reachable (a sleeping phone wakes about once a minute, sometimes only every few minutes). */
const REACHABLE_WINDOW_MS = 15 * 60 * 1000;

const relayRoleFilter = (role: string): Record<string, unknown> =>
  role === "both" ? {} : role === "ggnhome" ? { service: "ggnhome" } : { service: { $ne: "ggnhome" } };

export async function expireRelay(now = new Date()) {
  await SmsSend.updateMany({ kind: "relay", status: "pending", expiresAt: { $lt: now } }, { status: "expired", message: "", error: "Expired before a phone could send it" });
}

export async function relayPendingFor(role: string, now = new Date()) {
  await expireRelay(now);
  return SmsSend.countDocuments({
    kind: "relay",
    ...relayRoleFilter(role),
    expiresAt: { $gt: now },
    attempts: { $lt: MAX_ATTEMPTS },
    $or: [{ status: "pending" }, { status: "sending", claimedAt: { $lt: new Date(now.getTime() - RELAY_RECLAIM_MS) } }],
  });
}

async function claimRelay(device: { deviceId: string; name?: string | null; role?: string | null }, now: Date): Promise<Claimed | null> {
  await expireRelay(now);
  const msg = await SmsSend.findOneAndUpdate(
    {
      kind: "relay",
      ...relayRoleFilter(device.role ?? "both"),
      expiresAt: { $gt: now },
      attempts: { $lt: MAX_ATTEMPTS },
      $or: [{ status: "pending" }, { status: "sending", claimedAt: { $lt: new Date(now.getTime() - RELAY_RECLAIM_MS) } }],
    },
    { status: "sending", deviceId: device.deviceId, deviceName: device.name ?? "", claimedAt: now, dayKey: dayKeyOf(DateTime.fromJSDate(now).setZone(ZONE)), $inc: { attempts: 1 } },
    { sort: { createdAt: 1 }, new: true }
  );
  if (!msg) return null;
  return { id: String(msg._id), phoneNumber: msg.phone, message: msg.message, mode: msg.mode };
}

export interface RelayInput {
  phoneNumber?: unknown;
  message?: unknown;
  mode?: unknown;
  ttlSec?: unknown;
  ref?: unknown;
}

/** A website hands over one SMS. It is sent as soon as a phone is awake; it is dropped if no phone sends it within ttlSec. */
export async function queueRelay(service: string, input: RelayInput) {
  const phone = normalizePhone(String(input.phoneNumber ?? ""));
  if (!phone) throw ApiError.badRequest("phoneNumber must be a valid 10-digit Indian mobile number");
  const message = String(input.message ?? "").trim();
  if (!message) throw ApiError.badRequest("message is required");
  if (message.length > 600) throw ApiError.badRequest("message is too long (600 characters max)");
  if (input.mode !== undefined && input.mode !== "sms" && input.mode !== "display") throw ApiError.badRequest('mode must be "sms" or "display"');
  let ttl = RELAY_DEFAULT_TTL_SEC;
  if (input.ttlSec !== undefined && input.ttlSec !== null && input.ttlSec !== "") {
    ttl = Number(input.ttlSec);
    if (!Number.isFinite(ttl) || ttl < RELAY_MIN_TTL_SEC || ttl > RELAY_MAX_TTL_SEC) throw ApiError.badRequest(`ttlSec must be between ${RELAY_MIN_TTL_SEC} and ${RELAY_MAX_TTL_SEC}`);
    ttl = Math.round(ttl);
  }
  const send = await SmsSend.create({
    kind: "relay",
    service,
    mode: input.mode === "display" ? "display" : "sms",
    phone,
    message,
    status: "pending",
    window: "any",
    expiresAt: new Date(Date.now() + ttl * 1000),
    clientRef: String(input.ref ?? "").slice(0, 64),
  });
  return { id: String(send._id), status: "queued", expiresAt: send.expiresAt };
}

/** What a website may ask about a message it sent: only its own. */
export async function relayStatus(service: string, id: string) {
  if (!Types.ObjectId.isValid(id)) throw ApiError.notFound("Message not found");
  await expireRelay();
  const send = await SmsSend.findOne({ _id: id, kind: "relay", service }).lean();
  if (!send) throw ApiError.notFound("Message not found");
  return { id: String(send._id), status: send.status, delivery: send.delivery, error: send.error, sentAt: send.sentAt, createdAt: send.createdAt };
}

/** Lets a website decide up front whether handing over an SMS can work now. */
export async function relayHealth(service: string, now = new Date()) {
  await expireRelay(now);
  const since = new Date(now.getTime() - REACHABLE_WINDOW_MS);
  const phones = await SmsDevice.find({ enabled: true, ready: true, lastSeen: { $gt: since } }).lean();
  const usable = phones.filter((d) => (service === "ggnhome" ? d.role !== "shine" : d.role !== "ggnhome"));
  const pending = await SmsSend.countDocuments({ kind: "relay", service, status: { $in: ["pending", "sending"] }, expiresAt: { $gt: now } });
  return { phones: usable.length, pending };
}
