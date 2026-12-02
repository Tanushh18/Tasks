import request from "supertest";
import { DateTime } from "luxon";
import { createApp } from "../src/app";
import { SmsDevice } from "../src/models/SmsDevice";
import { SmsSend } from "../src/models/SmsSend";
import { SmsSettings } from "../src/models/SmsSettings";
import { SmsSheet } from "../src/models/SmsSheet";
import { Lead } from "../src/models/Lead";
import { Types } from "mongoose";
import { claimNext, effective, queueRelay, reportResult, secondsToNextWindow, statusForDevice, ZONE } from "../src/services/smsService";

const app = createApp();
const PHONE = { Authorization: "Bearer test123", "X-Device-Id": "phone-1", "X-Device-Name": "Test phone" };
const GGN = { Authorization: "Bearer relay-ggnhome-test" };
const SHINE = { Authorization: "Bearer relay-shine-test" };
const hello = { deviceId: "phone-1", name: "Test phone" };
/** Tests that pretend it is 2030 must keep the websites' messages alive that long too. */
const keepAlive = () => SmsSend.updateMany({ kind: "relay" }, { expiresAt: new Date("2040-01-01") });
const ist = (hhmm: string, day = "2030-01-07") => DateTime.fromISO(`${day}T${hhmm}:00`, { zone: ZONE }).toJSDate();

describe("relay: the websites' door", () => {
  it("refuses a missing or wrong key, and the phones' key is not a relay key", async () => {
    const body = { phoneNumber: "9876543210", message: "hi" };
    expect((await request(app).post("/api/sms-relay/send").send(body)).status).toBe(401);
    expect((await request(app).post("/api/sms-relay/send").set({ Authorization: "Bearer nope" }).send(body)).status).toBe(401);
    expect((await request(app).post("/api/sms-relay/send").set(PHONE).send(body)).status).toBe(401);
  });

  it("queues a message from a website and answers 202 with an id", async () => {
    const r = await request(app).post("/api/sms-relay/send").set(GGN).send({ phoneNumber: "98765 43210", message: "Your code is 1234", ref: "otp-1" });
    expect(r.status).toBe(202);
    expect(r.body.status).toBe("queued");
    const row = await SmsSend.findById(r.body.id);
    expect(row).toMatchObject({ kind: "relay", service: "ggnhome", phone: "+919876543210", status: "pending", mode: "sms", clientRef: "otp-1" });
  });

  it("validates the input", async () => {
    const send = (b: object) => request(app).post("/api/sms-relay/send").set(GGN).send(b);
    expect((await send({ phoneNumber: "123", message: "x" })).status).toBe(400);
    expect((await send({ phoneNumber: "9876543210", message: "" })).status).toBe(400);
    expect((await send({ phoneNumber: "9876543210", message: "a".repeat(601) })).status).toBe(400);
    expect((await send({ phoneNumber: "9876543210", message: "x", mode: "fax" })).status).toBe(400);
    expect((await send({ phoneNumber: "9876543210", message: "x", ttlSec: 5 })).status).toBe(400);
    expect((await send({ phoneNumber: "9876543210", message: "x", ttlSec: 9999 })).status).toBe(400);
    expect((await send({ phoneNumber: "9876543210", message: "x", ttlSec: 60 })).status).toBe(202);
  });

  it("lets a website read the status of its own messages only", async () => {
    const r = await request(app).post("/api/sms-relay/send").set(GGN).send({ phoneNumber: "9876543210", message: "hi" });
    const mine = await request(app).get(`/api/sms-relay/${r.body.id}`).set(GGN);
    expect(mine.status).toBe(200);
    expect(mine.body.status).toBe("pending");
    expect((await request(app).get(`/api/sms-relay/${r.body.id}`).set(SHINE)).status).toBe(404);
    expect((await request(app).get(`/api/sms-relay/${new Types.ObjectId()}`).set(GGN)).status).toBe(404);
    expect((await request(app).get("/api/sms-relay/not-an-id").set(GGN)).status).toBe(404);
  });

  it("reports how many phones are reachable and how many messages wait", async () => {
    await SmsDevice.create({ deviceId: "a", lastSeen: new Date(), role: "both" });
    await SmsDevice.create({ deviceId: "b", lastSeen: new Date(), role: "shine" });
    await SmsDevice.create({ deviceId: "c", lastSeen: new Date(Date.now() - 3600_000), role: "both" }); // asleep for an hour
    await queueRelay("ggnhome", { phoneNumber: "9876543210", message: "hi" });
    expect((await request(app).get("/api/sms-relay/health").set(GGN)).body).toEqual({ phones: 1, pending: 1 });
    expect((await request(app).get("/api/sms-relay/health").set(SHINE)).body).toEqual({ phones: 2, pending: 0 });
  });
});

describe("relay: the phones", () => {
  beforeEach(async () => {
    await SmsSettings.create({ key: "shine", dailyLimit: 90, hourlyLimit: 30, gapMinSec: 8, gapMaxSec: 14, lunchQuota: 30 });
  });

  it("hands a website message to a phone at any hour, with no window, gap or Pause in the way", async () => {
    await SmsSettings.updateOne({ key: "shine" }, { paused: true });
    await SmsDevice.create({ deviceId: "phone-1", nextAllowedAt: new Date(Date.now() + 3600_000) });
    const { id } = await queueRelay("ggnhome", { phoneNumber: "9876543210", message: "Your code is 4321" });
    await keepAlive();
    const m = await claimNext(hello, ist("03:00"));
    expect(m).toMatchObject({ id, phoneNumber: "+919876543210", message: "Your code is 4321", mode: "sms" });
    expect(await claimNext(hello, ist("03:00"))).toBeNull(); // handed out once
  });

  it("serves website messages before leads, oldest first", async () => {
    const owner = new Types.ObjectId();
    await Lead.create({ ownerId: owner, phone: "+919810000001", name: "L", origin: "Meta Sheet" });
    await SmsSheet.create({ sheet: "Meta Sheet", text: "Hi {name}", auto: true });
    const a = await queueRelay("shine", { phoneNumber: "9876543210", message: "first" });
    const b = await queueRelay("shine", { phoneNumber: "9876543211", message: "second" });
    await keepAlive();
    expect((await claimNext(hello, ist("13:30")))!.id).toBe(a.id);
    expect((await claimNext(hello, ist("13:30")))!.id).toBe(b.id);
    expect((await claimNext(hello, ist("13:30")))!.message).toBe("Hi L"); // then the lead
  });

  it("passes display messages as mode 'display' so the phone only shows them", async () => {
    await queueRelay("ggnhome", { phoneNumber: "9876543210", message: "Your code is 777", mode: "display" });
    expect((await claimNext(hello))!.mode).toBe("display");
  });

  it("keeps each phone to its role", async () => {
    await queueRelay("ggnhome", { phoneNumber: "9876543210", message: "ggn" });
    await SmsDevice.create({ deviceId: "shine-phone", role: "shine" });
    expect(await claimNext({ deviceId: "shine-phone" })).toBeNull();
    await SmsDevice.create({ deviceId: "ggn-phone", role: "ggnhome" });
    expect((await claimNext({ deviceId: "ggn-phone" }))!.message).toBe("ggn");
  });

  it("does not use a disabled or not-ready phone", async () => {
    await queueRelay("ggnhome", { phoneNumber: "9876543210", message: "x" });
    await SmsDevice.create({ deviceId: "phone-1", enabled: false });
    expect(await claimNext(hello)).toBeNull();
    await SmsDevice.updateOne({ deviceId: "phone-1" }, { enabled: true });
    expect(await claimNext({ ...hello, ready: false })).toBeNull();
  });

  it("drops a message nobody sent in time", async () => {
    const { id } = await queueRelay("ggnhome", { phoneNumber: "9876543210", message: "late" });
    await SmsSend.updateOne({ _id: id }, { expiresAt: new Date(Date.now() - 1000) });
    expect(await claimNext(hello)).toBeNull();
    const row = (await SmsSend.findById(id))!;
    expect(row.status).toBe("expired");
    expect(row.message).toBe("");
  });

  it("marks sent, wipes the text and does not count twice", async () => {
    const { id } = await queueRelay("ggnhome", { phoneNumber: "9876543210", message: "Your code is 999" });
    await claimNext(hello);
    await reportResult(id, "phone-1", "sent");
    await reportResult(id, "phone-1", "sent");
    const row = (await SmsSend.findById(id))!;
    expect(row).toMatchObject({ status: "sent", message: "" });
    expect((await SmsDevice.findOne({ deviceId: "phone-1" }))!.sentTotal).toBe(1);
  });

  it("puts a failed message back for another try, and gives up after 3", async () => {
    const { id } = await queueRelay("ggnhome", { phoneNumber: "9876543210", message: "retry me" });
    for (let i = 0; i < 3; i++) {
      const m = await claimNext(hello);
      expect(m!.id).toBe(id);
      await reportResult(id, "phone-1", "failed", "no signal");
    }
    expect(await claimNext(hello)).toBeNull();
    const row = (await SmsSend.findById(id))!;
    expect(row).toMatchObject({ status: "failed", message: "", attempts: 3 });
  });

  it("re-offers a message whose phone went silent", async () => {
    const { id } = await queueRelay("ggnhome", { phoneNumber: "9876543210", message: "stuck" });
    await claimNext(hello);
    expect(await claimNext({ deviceId: "phone-2" })).toBeNull(); // still being sent
    await SmsSend.updateOne({ _id: id }, { claimedAt: new Date(Date.now() - 60_000) });
    expect((await claimNext({ deviceId: "phone-2" }))!.id).toBe(id);
  });

  it("lets a phone wait for a message and answers as soon as one arrives (long poll)", async () => {
    setTimeout(() => void queueRelay("ggnhome", { phoneNumber: "9876543210", message: "hello" }), 300);
    const t0 = Date.now();
    const r = await request(app).get("/api/sms-gateway/next?wait=10").set(PHONE);
    expect(r.status).toBe(200);
    expect(r.body.message).toBe("hello");
    expect(Date.now() - t0).toBeLessThan(8000);
  });

  it("answers 204 when the wait runs out", async () => {
    const r = await request(app).get("/api/sms-gateway/next?wait=1").set(PHONE);
    expect(r.status).toBe(204);
    expect(r.headers["x-queue-pending"]).toBe("0");
  });
});

describe("status: tells the phone when to stay awake", () => {
  beforeEach(async () => {
    await SmsSettings.create({ key: "shine", dailyLimit: 90, hourlyLimit: 30, gapMinSec: 8, gapMaxSec: 14, lunchQuota: 30 });
  });

  it("says there is no work, and nothing to wait for, when everything is empty", async () => {
    const s = await statusForDevice("phone-1", ist("10:00"));
    expect(s).toMatchObject({ work: false, relayPending: 0, wakeInSec: null });
  });

  it("says there is work when a website message waits", async () => {
    await queueRelay("ggnhome", { phoneNumber: "9876543210", message: "x" });
    expect((await statusForDevice("phone-1")).work).toBe(true);
    expect((await statusForDevice("phone-1")).relayPending).toBe(1);
  });

  it("says there is work for leads only inside a sending window, and when the next one opens", async () => {
    await Lead.create({ ownerId: new Types.ObjectId(), phone: "+919810000001", name: "L", origin: "Meta Sheet" });
    await SmsSheet.create({ sheet: "Meta Sheet", text: "Hi", auto: true });
    const inWindow = await statusForDevice("phone-1", ist("13:30"));
    expect(inWindow).toMatchObject({ work: true, window: "lunch", wakeInSec: null });
    const before = await statusForDevice("phone-1", ist("10:00"));
    expect(before.work).toBe(false);
    expect(before.wakeInSec).toBe(3 * 3600); // 13:00 is 3 hours away
  });

  it("does not ask for a wake when Pause is on", async () => {
    await Lead.create({ ownerId: new Types.ObjectId(), phone: "+919810000001", name: "L", origin: "Meta Sheet" });
    await SmsSheet.create({ sheet: "Meta Sheet", text: "Hi", auto: true });
    await SmsSettings.updateOne({ key: "shine" }, { paused: true });
    expect(await statusForDevice("phone-1", ist("10:00"))).toMatchObject({ work: false, wakeInSec: null });
  });

  it("finds the next window, skipping days that are switched off", () => {
    const s = { ...effective({ paused: false } as any), days: [2] }; // Tuesday only
    // 2030-01-07 is a Monday: the next Tuesday window is lunch at 13:00 the next day.
    expect(secondsToNextWindow(s, ist("10:00"))).toBe(27 * 3600);
    expect(secondsToNextWindow({ ...s, days: [] }, ist("10:00"))).toBeNull();
  });
});

// Last on purpose: the per-minute counter lives in the server's memory, so flooding a service would affect later tests.
describe("relay: flood protection", () => {
  it("slows a website that floods it", async () => {
    let last = 0;
    for (let i = 0; i < 125; i++) last = (await request(app).get("/api/sms-relay/health").set(SHINE)).status;
    expect(last).toBe(429);
  });
});
