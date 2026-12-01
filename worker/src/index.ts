export interface Env {
  PINGME_SETTINGS: KVNamespace;
  REMINDER_SCHEDULER: DurableObjectNamespace;
  TWILIO_ACCOUNT_SID: string;
  TWILIO_AUTH_TOKEN: string;
  TWILIO_PHONE_NUMBER: string;
  PINGME_SECRET: string;
  GEMINI_API_KEY?: string;
}

const TWILIO_VOICE = "Polly.Matthew-Neural";

const DEFAULT_PRESETS: Record<string, string> = {
  morning: "08:00",
  afternoon: "13:00",
  evening: "18:00",
  night: "21:00"
};

function escapeXml(unsafe: string | null | undefined): string {
  if (!unsafe) return "";
  return String(unsafe).replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "&": return "&amp;";
      case "'": return "&apos;";
      case '"': return "&quot;";
      default: return c;
    }
  });
}

function say(text: string): string {
  return `<Say voice="${TWILIO_VOICE}">${escapeXml(text)}</Say>`;
}

function twimlResponse(body: string): Response {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n${body}\n</Response>`;
  return new Response(xml, {
    status: 200,
    headers: { "Content-Type": "text/xml; charset=utf-8" }
  });
}

// ─── Settings & DB Sync Helpers ──────────────────────────────────────────────

async function loadSettings(env: Env): Promise<any | null> {
  try {
    const rawSettings = await env.PINGME_SETTINGS.get("settings");
    if (rawSettings) {
      const parsed = JSON.parse(rawSettings);
      if (parsed && parsed.phoneNumber) return parsed;
    }
  } catch (err) {
    console.error("Failed to parse KV settings:", err);
  }

  // Fallback to db_sync.settings so calls work even if /settings wasn't hit separately
  try {
    const rawDb = await env.PINGME_SETTINGS.get("db_sync");
    if (rawDb) {
      const parsedDb = JSON.parse(rawDb);
      if (parsedDb?.settings) return parsedDb.settings;
    }
  } catch (err) {
    console.error("Failed to parse KV db_sync for settings:", err);
  }

  return null;
}

// Push action to sync_queue AND apply it directly to db_sync so any device refreshing gets fresh state
async function recordWorkerAction(env: Env, action: any): Promise<void> {
  // 1. Append to sync_queue
  try {
    const raw = await env.PINGME_SETTINGS.get("sync_queue");
    let queue: any[] = [];
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) queue = parsed;
      } catch {
        queue = [];
      }
    }
    queue.push(action);
    if (queue.length > 100) queue = queue.slice(-100);
    await env.PINGME_SETTINGS.put("sync_queue", JSON.stringify(queue));
  } catch (err) {
    console.error("pushSyncAction error:", err);
  }

  // 2. Apply directly to db_sync so pullDbFromWorker() is never stale
  try {
    const rawDb = await env.PINGME_SETTINGS.get("db_sync");
    if (!rawDb) return;
    const db = JSON.parse(rawDb);
    if (!db || !Array.isArray(db.reminders)) return;

    let changed = false;
    for (const r of db.reminders) {
      if (r.id !== action.reminderId) continue;
      if (action.type === "done") {
        r.status = "done";
        r.attemptCount = 0;
        r.callsStopped = false;
        changed = true;
      } else if (action.type === "rescheduled") {
        r.nextPingAt = action.nextPingAt;
        r.status = "pending";
        r.attemptCount = 0;
        r.callsStopped = false;
        changed = true;
      } else if (action.type === "callsStopped") {
        r.callsStopped = true;
        changed = true;
      } else if (action.type === "attemptIncremented") {
        r.attemptCount = action.attemptCount;
        changed = true;
      }
    }

    if (changed) {
      await env.PINGME_SETTINGS.put("db_sync", JSON.stringify(db));
    }
  } catch (err) {
    console.error("Failed to apply action to db_sync:", err);
  }
}

// ─── Timezone & Recurrence Helpers ───────────────────────────────────────────

function getLocalHourMinute(userTz: string): { hour: number; minute: number } {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: userTz || "America/Toronto",
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit"
    }).formatToParts(now);
    const hour = Number(parts.find(p => p.type === "hour")?.value ?? 0) % 24;
    const minute = Number(parts.find(p => p.type === "minute")?.value ?? 0);
    return { hour, minute };
  } catch {
    return { hour: now.getUTCHours(), minute: now.getUTCMinutes() };
  }
}

function getSlotTimestamp(slotName: string, presets: any, userTz: string, isTomorrow: boolean): number {
  const timeStr = presets?.[slotName] || DEFAULT_PRESETS[slotName] || "09:00";
  const [hStr, mStr] = timeStr.split(":");
  const h = Math.min(23, Math.max(0, Number(hStr) || 0));
  const m = Math.min(59, Math.max(0, Number(mStr) || 0));

  const safeTz = userTz || "America/Toronto";
  const baseDate = isTomorrow ? new Date(Date.now() + 24 * 60 * 60 * 1000) : new Date();

  try {
    const dateStr = new Intl.DateTimeFormat("en-CA", {
      timeZone: safeTz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(baseDate);

    // Get timezone offset for the target date (DST-aware)
    const tzOffsetParts = new Intl.DateTimeFormat("en-US", {
      timeZone: safeTz,
      timeZoneName: "longOffset"
    }).formatToParts(baseDate);
    const offsetPart = tzOffsetParts.find(p => p.type === "timeZoneName")?.value || "GMT";
    const offsetClean = offsetPart.replace("GMT", "") || "Z";

    const iso = `${dateStr}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00${offsetClean}`;
    const targetDate = new Date(iso);
    if (!isNaN(targetDate.getTime())) {
      return targetDate.getTime();
    }
  } catch (err) {
    console.error("getSlotTimestamp timezone error:", err);
  }

  return Date.now() + 60 * 60 * 1000;
}

function calculateNextPingAt(currentPingAt: number, recurrence: "none" | "daily" | "weekly" | number): number | null {
  if (!recurrence || recurrence === "none") return null;
  const now = Date.now();
  let next = currentPingAt || now;
  let interval = 0;

  if (recurrence === "daily") {
    interval = 24 * 60 * 60 * 1000;
  } else if (recurrence === "weekly") {
    interval = 7 * 24 * 60 * 60 * 1000;
  } else if (typeof recurrence === "number") {
    interval = recurrence * 60 * 1000;
  }

  if (interval <= 0 || isNaN(interval)) return null;

  let loops = 0;
  while (next <= now && loops < 1000) {
    next += interval;
    loops++;
  }
  return next;
}

// ─── Durable Object: ReminderScheduler ───────────────────────────────────────

export class ReminderScheduler {
  constructor(private state: DurableObjectState, private env: Env) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/schedule" && request.method === "POST") {
        const data: any = await request.json();
        const nextPingAt = Number(data.nextPingAt);
        if (!nextPingAt || isNaN(nextPingAt)) {
          return new Response(JSON.stringify({ error: "Invalid nextPingAt" }), {
            status: 400,
            headers: { "Content-Type": "application/json" }
          });
        }

        await this.state.storage.put({
          reminderId: data.reminderId || "",
          reminderText: data.reminderText || "PingMe reminder",
          nextPingAt,
          recurrence: data.recurrence || "none",
          workerUrl: data.workerUrl || "",
          attemptCount: 0,
          status: "pending"
        });

        await this.state.storage.setAlarm(nextPingAt);
        return new Response(JSON.stringify({ scheduled: true, nextPingAt }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      if (url.pathname === "/schedule" && request.method === "DELETE") {
        await this.state.storage.deleteAll();
        await this.state.storage.deleteAlarm();
        return new Response(JSON.stringify({ canceled: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      if (url.pathname === "/info" && request.method === "GET") {
        const reminderText = (await this.state.storage.get("reminderText")) || "PingMe reminder";
        const recurrence = (await this.state.storage.get("recurrence")) || "none";
        const status = (await this.state.storage.get("status")) || "pending";
        return new Response(JSON.stringify({ reminderText, recurrence, status }), {
          headers: { "Content-Type": "application/json" }
        });
      }

      if (url.pathname === "/reschedule" && request.method === "POST") {
        const data: any = await request.json();
        const nextPingAt = Number(data.nextPingAt) || (Date.now() + 10 * 60 * 1000);
        await this.state.storage.put({
          nextPingAt,
          status: data.status || "pending",
          attemptCount: 0
        });
        await this.state.storage.setAlarm(nextPingAt);
        return new Response(JSON.stringify({ rescheduled: true, nextPingAt }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }

      if (url.pathname === "/done" && request.method === "POST") {
        const recurrence: any = (await this.state.storage.get("recurrence")) || "none";
        const currentPingAt = (await this.state.storage.get("nextPingAt") as number) || Date.now();
        const nextPingAt = calculateNextPingAt(currentPingAt, recurrence);

        if (nextPingAt) {
          await this.state.storage.put({
            nextPingAt,
            attemptCount: 0,
            status: "pending"
          });
          await this.state.storage.setAlarm(nextPingAt);
          return new Response(JSON.stringify({ nextPingAt, rescheduled: true }), {
            headers: { "Content-Type": "application/json" }
          });
        } else {
          await this.state.storage.deleteAll();
          await this.state.storage.deleteAlarm();
          return new Response(JSON.stringify({ deleted: true }), {
            headers: { "Content-Type": "application/json" }
          });
        }
      }

      return new Response("Not found", { status: 404 });
    } catch (err: any) {
      console.error("DurableObject error:", err);
      return new Response(JSON.stringify({ error: err.message || "Internal DO error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" }
      });
    }
  }

  async alarm() {
    try {
      const reminderId = (await this.state.storage.get("reminderId") as string) || "";
      const status = (await this.state.storage.get("status") as string) || "pending";
      const workerUrl = (await this.state.storage.get("workerUrl") as string) || "";
      let attemptCount = (await this.state.storage.get("attemptCount") as number) || 0;

      // Guard against stale / deleted / completed alarms
      if (!reminderId || status === "done" || status === "callsStopped") {
        await this.state.storage.deleteAlarm();
        return;
      }

      const settings = await loadSettings(this.env);
      const phoneNumber = settings?.phoneNumber?.trim();
      if (!phoneNumber) {
        console.warn("Alarm skipped: no phoneNumber configured in settings for", reminderId);
        return;
      }

      if (attemptCount >= 3) {
        await this.state.storage.put("status", "callsStopped");
        await this.state.storage.deleteAlarm();
        await recordWorkerAction(this.env, { type: "callsStopped", reminderId });
        return;
      }

      // Initiate Twilio outbound call
      const callSuccess = await triggerTwilioCall(this.env, {
        to: phoneNumber,
        workerUrl,
        reminderId
      });

      if (!callSuccess) {
        console.error("Twilio outbound call failed for reminder:", reminderId);
      }

      attemptCount++;
      await this.state.storage.put("attemptCount", attemptCount);
      await recordWorkerAction(this.env, { type: "attemptIncremented", reminderId, attemptCount });

      // Schedule fallback re-ping alarm in case user does not answer or hangs up without pressing a key
      const repingInterval = Math.max(1, Number(settings?.repingIntervalMinutes) || 10);
      const nextPingAt = Date.now() + repingInterval * 60 * 1000;
      await this.state.storage.put("nextPingAt", nextPingAt);
      await this.state.storage.setAlarm(nextPingAt);
    } catch (err) {
      console.error("Alarm execution failed:", err);
    }
  }
}

async function triggerTwilioCall(
  env: Env,
  opts: { to: string; workerUrl: string; reminderId: string; testText?: string }
): Promise<boolean> {
  try {
    const basicAuth = btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`);
    const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls.json`;

    const twimlUrl = opts.testText
      ? `${opts.workerUrl}/twiml?reminderId=test&text=${encodeURIComponent(opts.testText)}`
      : `${opts.workerUrl}/twiml?reminderId=${encodeURIComponent(opts.reminderId)}`;

    const params = new URLSearchParams();
    params.append("To", opts.to);
    params.append("From", env.TWILIO_PHONE_NUMBER);
    params.append("Url", twimlUrl);
    params.append("Method", "POST");
    params.append("Timeout", "30");
    params.append("StatusCallback", `${opts.workerUrl}/webhook?reminderId=${encodeURIComponent(opts.reminderId)}`);
    params.append("StatusCallbackMethod", "POST");
    params.append("StatusCallbackEvent", "completed");

    const res = await fetch(twilioUrl, {
      method: "POST",
      headers: {
        "Authorization": `Basic ${basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: params.toString()
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error(`Twilio API error (${res.status}):`, errText);
      return false;
    }

    return true;
  } catch (e) {
    console.error("Twilio fetch exception:", e);
    return false;
  }
}

// ─── Gemini Voice Parsing (Cheapest Model: gemini-3.5-flash-lite) ────────────

async function parseVoiceWithGemini(
  apiKey: string,
  payload: {
    transcript: string;
    nowIso: string;
    timezone: string;
    categories: { id: string; name: string }[];
  }
): Promise<any> {
  const categoryList = (payload.categories || [])
    .map(c => `- id: "${c.id}", name: "${c.name}"`)
    .join("\n");

  const systemPrompt = `You are a fast, precise reminder parser for the PingMe app.
Current local date/time: ${payload.nowIso}
User timezone: ${payload.timezone}
Available categories:
${categoryList || '- id: "inbox", name: "Inbox"'}

Extract the reminder details from the user's spoken transcript and return ONLY valid JSON with these exact keys:
{
  "text": string (clean, concise action text for the reminder, e.g. "Take out the trash" or "Call the bank". Do NOT include "remind me to" or the time/date in text unless needed for clarity),
  "scheduledAtLocal": string (MUST be in "YYYY-MM-DDTHH:MM" 24-hour format in the user's local timezone, strictly in the future relative to current local date/time),
  "recurrence": "none" | "daily" | "weekly" | number (use a positive integer number of minutes ONLY if user says e.g. "every 30 minutes"),
  "categoryId": string (pick the best matching category id from the available categories, otherwise "inbox"),
  "confirmationQuestion": string (a short friendly sentence asking the user to confirm, e.g. "Set reminder 'Call the bank' for Tuesday, Dec 1 at 6:00 PM?")
}

Rules for time interpretation:
- If the user says "6 o'clock" or "at 6" without AM/PM, infer the most natural upcoming time (e.g., 6:00 PM for "six o'clock on Tuesday" unless they said morning; for today, if 6 AM already passed, use 6 PM).
- If the user mentions a weekday like "Tuesday", pick the next upcoming Tuesday (or today if today is Tuesday and the time hasn't passed yet).
- If the user gives a relative time like "in 20 minutes" or "in 2 hours", calculate it accurately from Current local date/time.
- If no time is mentioned at all, default to 1 hour from Current local date/time.`;

  const models = ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-2.5-flash-lite"];
  let lastError = "Unknown Gemini error";

  for (const model of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [{ text: `${systemPrompt}\n\nSpoken transcript: "${payload.transcript}"` }]
          }
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json"
        }
      })
    });

    if (!res.ok) {
      lastError = `Gemini ${model} error (${res.status}): ${await res.text()}`;
      console.error(lastError);
      continue;
    }

    const data: any = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      lastError = `Empty response from ${model}`;
      continue;
    }

    const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
    const parsed = JSON.parse(cleaned);
    return { ...parsed, model };
  }

  throw new Error(lastError);
}

// ─── Worker Routing & Logic ──────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    const corsHeaders: Record<string, string> = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-PingMe-Secret"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const isTwilioRoute = url.pathname.startsWith("/twiml") || url.pathname === "/webhook";

    if (!isTwilioRoute) {
      const secret = request.headers.get("X-PingMe-Secret");
      if (secret !== env.PINGME_SECRET) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }
    }

    try {
      // Route: POST /schedule
      if (url.pathname === "/schedule" && request.method === "POST") {
        let data: any = {};
        try {
          data = await request.json();
        } catch {
          return new Response(JSON.stringify({ error: "Invalid JSON" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        if (!data.reminderId) {
          return new Response(JSON.stringify({ error: "Missing reminderId" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        const id = env.REMINDER_SCHEDULER.idFromName(data.reminderId);
        const stub = env.REMINDER_SCHEDULER.get(id);

        const doRes = await stub.fetch("http://do/schedule", {
          method: "POST",
          body: JSON.stringify({ ...data, workerUrl: url.origin })
        });

        const body = await doRes.text();
        return new Response(body, {
          status: doRes.status,
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      // Route: DELETE /schedule/:id
      if (url.pathname.startsWith("/schedule/") && request.method === "DELETE") {
        const reminderId = decodeURIComponent(url.pathname.slice("/schedule/".length));
        if (!reminderId) {
          return new Response(JSON.stringify({ error: "Missing reminderId" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        const id = env.REMINDER_SCHEDULER.idFromName(reminderId);
        const stub = env.REMINDER_SCHEDULER.get(id);

        await stub.fetch("http://do/schedule", { method: "DELETE" });
        return new Response(JSON.stringify({ canceled: true }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      // Route: GET /sync
      if (url.pathname === "/sync" && request.method === "GET") {
        const raw = await env.PINGME_SETTINGS.get("sync_queue");
        let actions = [];
        try {
          actions = raw ? JSON.parse(raw) : [];
        } catch {
          actions = [];
        }
        if (actions.length > 0) {
          await env.PINGME_SETTINGS.put("sync_queue", "[]");
        }
        return new Response(JSON.stringify({ actions }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      // Route: GET /db
      if (url.pathname === "/db" && request.method === "GET") {
        const db = await env.PINGME_SETTINGS.get("db_sync");
        return new Response(db || "{}", {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      // Route: POST /db
      if (url.pathname === "/db" && request.method === "POST") {
        const rawText = await request.text();
        await env.PINGME_SETTINGS.put("db_sync", rawText);

        // Keep "settings" key in sync so alarm() always has the latest phoneNumber & preferences
        try {
          const parsed = JSON.parse(rawText);
          if (parsed?.settings) {
            await env.PINGME_SETTINGS.put("settings", JSON.stringify(parsed.settings));
          }
        } catch {
          // ignore non-JSON
        }

        return new Response(JSON.stringify({ saved: true }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      // Route: POST /settings
      if (url.pathname === "/settings" && request.method === "POST") {
        const settings = await request.json();
        await env.PINGME_SETTINGS.put("settings", JSON.stringify(settings));
        return new Response(JSON.stringify({ saved: true }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      // Route: POST /test-call — lets user verify Twilio call flow from Settings
      if (url.pathname === "/test-call" && request.method === "POST") {
        const settings = await loadSettings(env);
        const phoneNumber = settings?.phoneNumber?.trim();
        if (!phoneNumber) {
          return new Response(JSON.stringify({ error: "No phone number saved in Settings" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        const ok = await triggerTwilioCall(env, {
          to: phoneNumber,
          workerUrl: url.origin,
          reminderId: "test",
          testText: "This is a test call from PingMe. Your reminder calls are working properly."
        });

        if (!ok) {
          return new Response(JSON.stringify({ error: "Twilio call failed. Check Worker logs and phone number format (+1...)." }), {
            status: 502,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        return new Response(JSON.stringify({ ok: true }), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      // Route: POST /parse-voice — parses spoken reminder using Gemini Flash-Lite
      if (url.pathname === "/parse-voice" && request.method === "POST") {
        const body: any = await request.json();
        const transcript = (body?.transcript || "").trim();
        if (!transcript) {
          return new Response(JSON.stringify({ error: "Transcript is required" }), {
            status: 400,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        const apiKey = env.GEMINI_API_KEY || body?.apiKey;
        if (!apiKey) {
          return new Response(JSON.stringify({ error: "GEMINI_API_KEY is not configured on the Worker." }), {
            status: 500,
            headers: { "Content-Type": "application/json", ...corsHeaders }
          });
        }

        const parsed = await parseVoiceWithGemini(apiKey, {
          transcript,
          nowIso: body.nowIso || new Date().toISOString(),
          timezone: body.timezone || "America/Toronto",
          categories: Array.isArray(body.categories) ? body.categories : []
        });

        return new Response(JSON.stringify(parsed), {
          headers: { "Content-Type": "application/json", ...corsHeaders }
        });
      }

      // ─── Twilio Call Flow endpoints (Voice IVR Decision Tree) ──────────────────

      // Route: POST|GET /twiml
      if (url.pathname === "/twiml" && (request.method === "POST" || request.method === "GET")) {
        const reminderId = url.searchParams.get("reminderId") || "";
        const retry = parseInt(url.searchParams.get("retry") || "0", 10) || 0;

        // Handle test calls cleanly
        if (reminderId === "test") {
          const testText = url.searchParams.get("text") || "This is a test call from PingMe.";
          return twimlResponse(`  ${say(testText)}\n  <Hangup/>`);
        }

        if (!reminderId) {
          return twimlResponse(`  ${say("No reminder ID was specified. Goodbye.")}\n  <Hangup/>`);
        }

        if (retry >= 3) {
          return twimlResponse(`  ${say("I didn't hear a response. I will try calling you again later. Goodbye.")}\n  <Hangup/>`);
        }

        const id = env.REMINDER_SCHEDULER.idFromName(reminderId);
        const stub = env.REMINDER_SCHEDULER.get(id);

        let reminderText = "scheduled reminder";
        try {
          const infoRes = await stub.fetch("http://do/info");
          if (infoRes.ok) {
            const info = (await infoRes.json()) as any;
            if (info?.reminderText) reminderText = info.reminderText;
          }
        } catch (e) {
          console.error("Failed to fetch DO info:", e);
        }

        const settings = await loadSettings(env);
        const name = settings?.name?.trim() || "friend";
        const greeting = retry === 0
          ? `Hi ${name}, you have a reminder: ${reminderText}. Press 1 to snooze, press 2 to push to later, or press 0 to mark as done.`
          : `Reminder: ${reminderText}. Press 1 to snooze, press 2 to push, or press 0 for done.`;

        const gatherAction = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=main`;
        const redirectUrl = `${url.origin}/twiml?reminderId=${encodeURIComponent(reminderId)}&amp;retry=${retry + 1}`;

        return twimlResponse(
          `  <Gather input="dtmf" numDigits="1" timeout="10" action="${gatherAction}" method="POST">\n` +
          `    ${say(greeting)}\n` +
          `  </Gather>\n` +
          `  ${say("Sorry, I didn't hear an option.")}\n` +
          `  <Redirect method="POST">${redirectUrl}</Redirect>`
        );
      }

      // Route: POST|GET /twiml/gather
      if (url.pathname === "/twiml/gather" && (request.method === "POST" || request.method === "GET")) {
        const reminderId = url.searchParams.get("reminderId") || "";
        const step = url.searchParams.get("step") || "main";

        let rawDigits = "";
        if (request.method === "POST") {
          try {
            const formData = await request.formData();
            rawDigits = formData.get("Digits")?.toString() || "";
          } catch {
            // fallback to query param
          }
        }
        if (!rawDigits) {
          rawDigits = url.searchParams.get("Digits") || "";
        }
        rawDigits = rawDigits.trim();

        if (!reminderId) {
          return twimlResponse(`  ${say("Invalid reminder ID. Goodbye.")}\n  <Hangup/>`);
        }

        const id = env.REMINDER_SCHEDULER.idFromName(reminderId);
        const stub = env.REMINDER_SCHEDULER.get(id);

        const settings = await loadSettings(env);
        const presets = settings?.presets || DEFAULT_PRESETS;
        const userTz = settings?.timezone || "America/Toronto";

        const mainRedirect = `${url.origin}/twiml?reminderId=${encodeURIComponent(reminderId)}&amp;retry=1`;

        // ── Sub-step: MAIN MENU ──
        if (step === "main") {
          // 0 = Mark done
          if (rawDigits === "0") {
            try {
              const res = await stub.fetch("http://do/done", { method: "POST" });
              const status = (await res.json()) as any;

              if (status?.rescheduled) {
                await recordWorkerAction(env, { type: "rescheduled", reminderId, nextPingAt: status.nextPingAt });
                return twimlResponse(`  ${say("Done. Next occurrence scheduled. Goodbye.")}\n  <Hangup/>`);
              } else {
                await recordWorkerAction(env, { type: "done", reminderId });
                return twimlResponse(`  ${say("Done. Reminder completed. Goodbye.")}\n  <Hangup/>`);
              }
            } catch (e) {
              console.error("Done processing error:", e);
              return twimlResponse(`  ${say("Done. Reminder completed. Goodbye.")}\n  <Hangup/>`);
            }
          }

          // 1 = Snooze
          if (rawDigits === "1") {
            const actionUrl = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=snooze`;
            return twimlResponse(
              `  <Gather input="dtmf" finishOnKey="#" numDigits="4" timeout="12" action="${actionUrl}" method="POST">\n` +
              `    ${say("How many minutes? Enter the number, then press the pound key.")}\n` +
              `  </Gather>\n` +
              `  ${say("I didn't hear a number.")}\n` +
              `  <Redirect method="POST">${mainRedirect}</Redirect>`
            );
          }

          // 2 = Push later
          if (rawDigits === "2") {
            const actionUrl = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=push-day`;
            return twimlResponse(
              `  <Gather input="dtmf" numDigits="1" timeout="10" action="${actionUrl}" method="POST">\n` +
              `    ${say("Press 1 for today, or press 2 for tomorrow.")}\n` +
              `  </Gather>\n` +
              `  ${say("I didn't get that.")}\n` +
              `  <Redirect method="POST">${mainRedirect}</Redirect>`
            );
          }

          // Invalid digit on main menu
          const retryAction = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=main`;
          return twimlResponse(
            `  <Gather input="dtmf" numDigits="1" timeout="10" action="${retryAction}" method="POST">\n` +
            `    ${say("I didn't recognize that option. Press 1 to snooze, press 2 to push, or press 0 to mark as done.")}\n` +
            `  </Gather>\n` +
            `  <Redirect method="POST">${mainRedirect}</Redirect>`
          );
        }

        // ── Sub-step: SNOOZE MINUTES ──
        if (step === "snooze") {
          const minutes = parseInt(rawDigits.replace(/\D/g, ""), 10);
          if (!isNaN(minutes) && minutes > 0 && minutes <= 1440) {
            const nextPingAt = Date.now() + minutes * 60 * 1000;
            await stub.fetch("http://do/reschedule", {
              method: "POST",
              body: JSON.stringify({ nextPingAt, status: "snoozed" })
            });
            await recordWorkerAction(env, { type: "rescheduled", reminderId, nextPingAt });
            const label = minutes === 1 ? "1 minute" : `${minutes} minutes`;
            return twimlResponse(`  ${say(`Snoozed for ${label}. Goodbye.`)}\n  <Hangup/>`);
          } else {
            const actionUrl = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=snooze`;
            return twimlResponse(
              `  <Gather input="dtmf" finishOnKey="#" numDigits="4" timeout="12" action="${actionUrl}" method="POST">\n` +
              `    ${say("Please enter a valid number of minutes between 1 and 1440, then press pound.")}\n` +
              `  </Gather>\n` +
              `  <Redirect method="POST">${mainRedirect}</Redirect>`
            );
          }
        }

        // ── Sub-step: PUSH TODAY vs TOMORROW ──
        if (step === "push-day") {
          if (rawDigits === "1") {
            return handlePushTodayPrompt(url, reminderId, presets, userTz);
          }
          if (rawDigits === "2") {
            return handlePushTomorrowPrompt(url, reminderId);
          }

          const actionUrl = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=push-day`;
          return twimlResponse(
            `  <Gather input="dtmf" numDigits="1" timeout="10" action="${actionUrl}" method="POST">\n` +
            `    ${say("Invalid selection. Press 1 for today, or press 2 for tomorrow.")}\n` +
            `  </Gather>\n` +
            `  <Redirect method="POST">${mainRedirect}</Redirect>`
          );
        }

        // ── Sub-step: PUSH TODAY SELECT ──
        if (step === "push-today") {
          const slotsStr = url.searchParams.get("slots") || "morning,afternoon,evening,night";
          const availableSlots = slotsStr.split(",").filter(Boolean);
          const index = parseInt(rawDigits, 10) - 1;

          if (!isNaN(index) && index >= 0 && index < availableSlots.length) {
            const selectedSlot = availableSlots[index];
            const nextPingAt = getSlotTimestamp(selectedSlot, presets, userTz, false);

            await stub.fetch("http://do/reschedule", {
              method: "POST",
              body: JSON.stringify({ nextPingAt, status: "pushed" })
            });
            await recordWorkerAction(env, { type: "rescheduled", reminderId, nextPingAt });
            return twimlResponse(`  ${say(`Pushed to today ${selectedSlot}. Goodbye.`)}\n  <Hangup/>`);
          } else {
            const optionsText = availableSlots.map((s, idx) => `Press ${idx + 1} for ${s}.`).join(" ");
            const actionUrl = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=push-today&amp;slots=${encodeURIComponent(slotsStr)}`;
            return twimlResponse(
              `  <Gather input="dtmf" numDigits="1" timeout="10" action="${actionUrl}" method="POST">\n` +
              `    ${say(`Invalid selection. ${optionsText}`)}\n` +
              `  </Gather>\n` +
              `  <Redirect method="POST">${mainRedirect}</Redirect>`
            );
          }
        }

        // ── Sub-step: PUSH TOMORROW SELECT ──
        if (step === "push-tomorrow") {
          const tomorrowSlots = ["morning", "afternoon", "evening", "night"];
          const index = parseInt(rawDigits, 10) - 1;

          if (!isNaN(index) && index >= 0 && index < tomorrowSlots.length) {
            const selectedSlot = tomorrowSlots[index];
            const nextPingAt = getSlotTimestamp(selectedSlot, presets, userTz, true);

            await stub.fetch("http://do/reschedule", {
              method: "POST",
              body: JSON.stringify({ nextPingAt, status: "pushed" })
            });
            await recordWorkerAction(env, { type: "rescheduled", reminderId, nextPingAt });
            return twimlResponse(`  ${say(`Pushed to tomorrow ${selectedSlot}. Goodbye.`)}\n  <Hangup/>`);
          } else {
            const actionUrl = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=push-tomorrow`;
            return twimlResponse(
              `  <Gather input="dtmf" numDigits="1" timeout="10" action="${actionUrl}" method="POST">\n` +
              `    ${say("Invalid selection. Press 1 for morning, 2 for afternoon, 3 for evening, or 4 for night.")}\n` +
              `  </Gather>\n` +
              `  <Redirect method="POST">${mainRedirect}</Redirect>`
            );
          }
        }

        // Fallback for any unexpected step
        return twimlResponse(
          `  ${say("Returning to reminder menu.")}\n` +
          `  <Redirect method="POST">${mainRedirect}</Redirect>`
        );
      }

      // Route: POST /webhook (Twilio StatusCallback)
      if (url.pathname === "/webhook" && request.method === "POST") {
        return new Response("OK", { status: 200 });
      }

      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    } catch (topLevelError: any) {
      console.error("Top-level Worker error:", topLevelError);
      if (isTwilioRoute) {
        return twimlResponse(
          `  ${say("Sorry, an error occurred while processing your request. Please try again later.")}\n` +
          `  <Hangup/>`
        );
      }

      return new Response(JSON.stringify({ error: topLevelError?.message || "Internal server error" }), {
        status: 500,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }
  }
};

// ─── Helper Functions for Push Flow ──────────────────────────────────────────

function handlePushTodayPrompt(
  url: URL,
  reminderId: string,
  presets: any,
  userTz: string
): Response {
  const { hour, minute } = getLocalHourMinute(userTz);
  const localMinutes = hour * 60 + minute;

  const slotMinutesMap = (timeStr?: string) => {
    if (!timeStr) return 0;
    const [sh, sm] = timeStr.split(":").map(Number);
    return (sh || 0) * 60 + (sm || 0);
  };

  const slotsList = [
    { name: "morning", mins: slotMinutesMap(presets.morning || DEFAULT_PRESETS.morning) },
    { name: "afternoon", mins: slotMinutesMap(presets.afternoon || DEFAULT_PRESETS.afternoon) },
    { name: "evening", mins: slotMinutesMap(presets.evening || DEFAULT_PRESETS.evening) },
    { name: "night", mins: slotMinutesMap(presets.night || DEFAULT_PRESETS.night) }
  ];

  const available = slotsList.filter(s => s.mins > localMinutes);
  const mainRedirect = `${url.origin}/twiml?reminderId=${encodeURIComponent(reminderId)}&amp;retry=1`;

  if (available.length === 0) {
    const actionUrl = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=push-tomorrow`;
    return twimlResponse(
      `  <Gather input="dtmf" numDigits="1" timeout="10" action="${actionUrl}" method="POST">\n` +
      `    ${say("Today's remaining options have all passed. Showing tomorrow's options. Press 1 for morning, 2 for afternoon, 3 for evening, or 4 for night.")}\n` +
      `  </Gather>\n` +
      `  <Redirect method="POST">${mainRedirect}</Redirect>`
    );
  }

  const optionsText = available.map((s, idx) => `Press ${idx + 1} for ${s.name}.`).join(" ");
  const slotsParam = available.map(a => a.name).join(",");
  const actionUrl = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=push-today&amp;slots=${encodeURIComponent(slotsParam)}`;

  return twimlResponse(
    `  <Gather input="dtmf" numDigits="1" timeout="10" action="${actionUrl}" method="POST">\n` +
    `    ${say(optionsText)}\n` +
    `  </Gather>\n` +
    `  <Redirect method="POST">${mainRedirect}</Redirect>`
  );
}

function handlePushTomorrowPrompt(url: URL, reminderId: string): Response {
  const actionUrl = `${url.origin}/twiml/gather?reminderId=${encodeURIComponent(reminderId)}&amp;step=push-tomorrow`;
  const mainRedirect = `${url.origin}/twiml?reminderId=${encodeURIComponent(reminderId)}&amp;retry=1`;

  return twimlResponse(
    `  <Gather input="dtmf" numDigits="1" timeout="10" action="${actionUrl}" method="POST">\n` +
    `    ${say("Press 1 for morning, 2 for afternoon, 3 for evening, or 4 for night.")}\n` +
    `  </Gather>\n` +
    `  <Redirect method="POST">${mainRedirect}</Redirect>`
  );
}
