import { Hono } from "hono";
import { memberSpaceIds } from "./access";
import { deputyAreas, deputyReady, hhmm, shiftsOn } from "./deputy";
import { all, bad, first, forbidden, isDev, notFound, now, run, uid, type Env, type HonoEnv, type User } from "./env";
import { notify } from "./mail";
import { createTask, type TaskRow } from "./tasks";

/**
 * Maintenance: an asset register per business, recurring upkeep jobs that turn into tasks,
 * a log of what was done, and the asset's documents (manuals, invoices, photos).
 */

export type AssetRow = {
  id: string; space_id: string; name: string; category: string; location: string; make: string; model: string;
  serial: string; supplier: string; supplier_contact: string; purchased_on: string | null; warranty_until: string | null;
  notes: string; status: "active" | "out_of_service" | "retired"; photo_file_id: string | null;
  created_by: string; created_at: number; updated_at: number;
};
export type ScheduleRow = {
  id: string; asset_id: string; title: string; notes: string; every_n: number; every_unit: "day" | "week" | "month" | "year";
  assign_mode: "person" | "shift"; assignee_id: string | null; deputy_area_id: string | null; deputy_area_name: string;
  shift_pick: "first" | "last"; fallback_id: string | null; lead_days: number; next_due: string; last_done: string | null;
  active: number; current_task_id: string | null; created_by: string; created_at: number; updated_at: number;
};
type LogRow = {
  id: string; asset_id: string; schedule_id: string | null; task_id: string | null; kind: string; happened_on: string;
  user_id: string | null; title: string; notes: string; cost_pence: number | null; created_at: number;
};
type FileRow = { id: string; asset_id: string; log_id: string | null; kind: string; name: string; mime: string; bytes: number; uploaded_by: string | null; created_at: number };

const isDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const UNITS = ["day", "week", "month", "year"] as const;
const LOG_KINDS = ["service", "repair", "fault", "note"] as const;
const FILE_KINDS = ["photo", "manual", "invoice", "certificate", "other"] as const;
const FILE_TYPES = [
  "application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/avif",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/msword",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.ms-excel",
  "text/plain", "text/csv", "video/mp4", "video/quicktime",
];
const MAX_FILE = 25 * 1024 * 1024;

/** Today's date in London, as YYYY-MM-DD. */
export const londonToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());

const iso = (d: Date) => d.toISOString().slice(0, 10);
export function addInterval(date: string, n: number, unit: ScheduleRow["every_unit"]): string {
  const d = new Date(date + "T00:00:00Z");
  if (unit === "day") d.setUTCDate(d.getUTCDate() + n);
  else if (unit === "week") d.setUTCDate(d.getUTCDate() + 7 * n);
  else {
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + (unit === "year" ? 12 * n : n));
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
  }
  return iso(d);
}
const addDays = (date: string, n: number) => addInterval(date, n, "day");

/** The next due date after the current one, never today or earlier. */
function advance(s: Pick<ScheduleRow, "next_due" | "every_n" | "every_unit">, today: string): string {
  let next = addInterval(s.next_due, s.every_n, s.every_unit);
  for (let i = 0; next <= today && i < 2000; i++) next = addInterval(next, s.every_n, s.every_unit);
  return next;
}

export const everyLabel = (n: number, unit: string) => (n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`);

// ---------- Turning schedules into tasks ----------

type Pick_ = { id: string | null; why: string };

/** Who should do a job: the named person, or whoever is on shift in the Deputy area that day. */
async function chooseAssignee(env: Env, s: ScheduleRow, asset: AssetRow, date: string): Promise<Pick_> {
  if (s.assign_mode === "person") return { id: s.assignee_id, why: "" };
  const area = s.deputy_area_name || "the area";
  const fallback = (why: string): Pick_ => ({ id: s.fallback_id, why: s.fallback_id ? `${why} Given to the fallback person.` : why });
  if (!s.deputy_area_id) return fallback("No Deputy area is set for this job.");
  if (!deputyReady(env)) {
    if (isDev(env)) {
      // Local development: pretend the space's members take turns on shift.
      const members = await all<{ user_id: string; name: string }>(env.DB, "SELECT m.user_id, u.name FROM space_members m JOIN users u ON u.id = m.user_id WHERE m.space_id = ? AND u.active = 1 ORDER BY u.name", asset.space_id);
      if (members.length) {
        const m = members[Number(date.replace(/-/g, "")) % members.length];
        return { id: m.user_id, why: `On the ${s.shift_pick === "first" ? "opening" : "closing"} shift in ${area} (simulated rota: Deputy isn't connected in development).` };
      }
    }
    return fallback("Deputy isn't connected, so the rota couldn't be checked.");
  }
  let shifts;
  try {
    shifts = await shiftsOn(env, date, s.deputy_area_id);
  } catch (e) {
    console.error("deputy", e);
    return fallback("Deputy couldn't be reached to check the rota.");
  }
  if (!shifts.length) return fallback(`Nobody is on the Deputy rota in ${area} on ${date}.`);
  const users = await all<{ id: string; name: string; email: string }>(env.DB, "SELECT id, name, email FROM users WHERE active = 1 AND role != 'guest'");
  const byEmail = new Map(users.map((u) => [u.email.toLowerCase(), u]));
  const byName = new Map(users.map((u) => [u.name.trim().toLowerCase(), u]));
  // Opening shift: earliest start. Closing shift: latest finish.
  const ordered = [...shifts].sort((a, b) => (s.shift_pick === "first" ? a.start - b.start : b.end - a.end));
  for (const sh of ordered) {
    const u = (sh.email && byEmail.get(sh.email)) || byName.get(sh.name.toLowerCase());
    if (u) return { id: u.id, why: `On the ${s.shift_pick === "first" ? "opening" : "closing"} shift in ${area}, ${hhmm(sh.start)}–${hhmm(sh.end)}, per Deputy.` };
  }
  return fallback(`${ordered.map((x) => x.name).join(", ")} ${ordered.length === 1 ? "is" : "are"} on shift in ${area} but not in Atrium.`);
}

async function createJob(env: Env, origin: string, s: ScheduleRow, asset: AssetRow, today: string): Promise<TaskRow> {
  // Shift jobs are done on the day; named-person jobs keep their due date.
  const due = s.assign_mode === "shift" && s.next_due < today ? today : s.next_due;
  const who = await chooseAssignee(env, s, asset, due);
  const notes = [s.notes.trim(), `${everyLabel(s.every_n, s.every_unit)} · ${asset.name}${asset.location ? ` (${asset.location})` : ""}`, who.why]
    .filter(Boolean).join("\n\n");
  const task = await createTask(env, {
    title: `${s.title} – ${asset.name}`, notes, assignee_id: who.id, creator_id: s.created_by, space_id: asset.space_id,
    project: "Maintenance", due, needs_owner: !who.id,
  });
  await env.DB.batch([
    env.DB.prepare("UPDATE tasks SET asset_id = ?, schedule_id = ? WHERE id = ?").bind(asset.id, s.id, task.id),
    env.DB.prepare("UPDATE asset_schedules SET current_task_id = ?, updated_at = ? WHERE id = ?").bind(task.id, now(), s.id),
  ]);
  if (who.id) {
    await notify(env, origin, {
      user_id: who.id, actor_id: null, type: "task", title: "Maintenance job for you", body: task.title,
      url: `/tasks?open=${task.id}`, email: !!origin,
    });
  }
  return task;
}

/**
 * Creates a task for every active schedule whose job has come round (allowing for its lead time)
 * and that has no open task already. Run each morning, and straight after a schedule changes.
 */
export async function generateDue(env: Env, origin = "", onlySchedule?: string): Promise<number> {
  const today = londonToday();
  const rows = await all<ScheduleRow & { a_json: string }>(
    env.DB,
    `SELECT s.*, json_object('id', a.id, 'space_id', a.space_id, 'name', a.name, 'location', a.location, 'status', a.status) AS a_json
       FROM asset_schedules s JOIN assets a ON a.id = s.asset_id
      WHERE s.active = 1 AND a.status != 'retired'
        AND (s.current_task_id IS NULL OR s.current_task_id NOT IN (SELECT id FROM tasks))
        ${onlySchedule ? "AND s.id = ?" : ""}`,
    ...(onlySchedule ? [onlySchedule] : []),
  );
  let made = 0;
  for (const s of rows) {
    const lead = s.assign_mode === "shift" ? 0 : Math.max(0, s.lead_days);
    if (addDays(s.next_due, -lead) > today) continue;
    try {
      await createJob(env, origin, s, JSON.parse(s.a_json) as AssetRow, today);
      made++;
    } catch (e) {
      console.error("maintenance job", s.id, e);
    }
  }
  return made;
}

/** A maintenance task was ticked off: log it and move the schedule on. */
export async function onTaskDone(env: Env, origin: string, task: TaskRow & { schedule_id?: string | null }, user: User) {
  if (!task.schedule_id) return;
  const s = await first<ScheduleRow>(env.DB, "SELECT * FROM asset_schedules WHERE id = ?", task.schedule_id);
  if (!s || s.current_task_id !== task.id) return;
  const today = londonToday();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO asset_log (id, asset_id, schedule_id, task_id, kind, happened_on, user_id, title, notes, created_at) VALUES (?, ?, ?, ?, 'done', ?, ?, ?, '', ?)")
      .bind(uid(), s.asset_id, s.id, task.id, today, user.id, s.title, now()),
    env.DB.prepare("UPDATE asset_schedules SET last_done = ?, next_due = ?, current_task_id = NULL, updated_at = ? WHERE id = ?")
      .bind(today, advance(s, today), now(), s.id),
  ]);
  await generateDue(env, origin, s.id);
}

/** A maintenance task was deleted: count that occurrence as skipped, so it isn't made again tomorrow. */
export async function onTaskDeleted(env: Env, taskId: string, user: User) {
  const s = await first<ScheduleRow>(env.DB, "SELECT * FROM asset_schedules WHERE current_task_id = ?", taskId);
  if (!s) return;
  const today = londonToday();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO asset_log (id, asset_id, schedule_id, task_id, kind, happened_on, user_id, title, notes, created_at) VALUES (?, ?, ?, NULL, 'skipped', ?, ?, ?, 'The task was deleted.', ?)")
      .bind(uid(), s.asset_id, s.id, today, user.id, s.title, now()),
    env.DB.prepare("UPDATE asset_schedules SET next_due = ?, current_task_id = NULL, updated_at = ? WHERE id = ?").bind(advance(s, today), now(), s.id),
  ]);
}

// ---------- API ----------

export const assets = new Hono<HonoEnv>();

async function spacesFor(env: Env, user: User) {
  if (user.role === "guest") throw forbidden();
  return memberSpaceIds(env, user);
}

async function loadAsset(c: { env: Env; var: { user: User } }, id: string): Promise<AssetRow> {
  const a = await first<AssetRow>(c.env.DB, "SELECT * FROM assets WHERE id = ?", id);
  if (!a) throw notFound("That asset no longer exists.");
  const spaces = await spacesFor(c.env, c.var.user);
  if (!spaces.has(a.space_id)) throw forbidden();
  return a;
}

async function loadSchedule(c: { env: Env; var: { user: User } }, id: string) {
  const s = await first<ScheduleRow>(c.env.DB, "SELECT * FROM asset_schedules WHERE id = ?", id);
  if (!s) throw notFound("That schedule no longer exists.");
  const asset = await loadAsset(c, s.asset_id);
  return { s, asset };
}

const ASSET_FIELDS = ["name", "category", "location", "make", "model", "serial", "supplier", "supplier_contact", "notes"] as const;

function assetPatch(b: Record<string, unknown>) {
  const sets: [string, unknown][] = [];
  for (const f of ASSET_FIELDS) if (b[f] !== undefined) sets.push([f, String(b[f] ?? "").slice(0, f === "notes" ? 20_000 : 300)]);
  for (const f of ["purchased_on", "warranty_until"]) if (b[f] !== undefined) sets.push([f, isDate(b[f]) ? b[f] : null]);
  if (b.status !== undefined) {
    if (!["active", "out_of_service", "retired"].includes(String(b.status))) throw bad("Unknown status.");
    sets.push(["status", b.status]);
  }
  return sets;
}

// Everything for the overview: assets in my spaces, with their schedules.
assets.get("/", async (c) => {
  const spaces = await spacesFor(c.env, c.var.user);
  if (!spaces.size) return c.json({ assets: [], schedules: [], deputy: deputyReady(c.env) });
  const marks = [...spaces].map(() => "?").join(",");
  const [list, schedules] = await Promise.all([
    all<AssetRow>(c.env.DB, `SELECT * FROM assets WHERE space_id IN (${marks}) ORDER BY name COLLATE NOCASE`, ...spaces),
    all<ScheduleRow & { task_assignee: string | null; task_status: string | null }>(
      c.env.DB,
      `SELECT s.*, t.assignee_id AS task_assignee, t.status AS task_status FROM asset_schedules s
         JOIN assets a ON a.id = s.asset_id LEFT JOIN tasks t ON t.id = s.current_task_id
        WHERE a.space_id IN (${marks}) ORDER BY s.next_due`,
      ...spaces,
    ),
  ]);
  return c.json({ assets: list, schedules, deputy: deputyReady(c.env) || isDev(c.env) });
});

assets.post("/", async (c) => {
  const user = c.var.user;
  const b = await c.req.json<Record<string, unknown>>();
  const name = String(b.name ?? "").trim();
  if (!name) throw bad("Give the asset a name.");
  const spaceId = String(b.space_id ?? "");
  const spaces = await spacesFor(c.env, user);
  if (!spaces.has(spaceId)) throw forbidden("Choose a business you belong to.");
  const id = uid();
  const ts = now();
  await run(c.env.DB, "INSERT INTO assets (id, space_id, name, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", id, spaceId, name.slice(0, 300), user.id, ts, ts);
  const sets = assetPatch({ ...b, name: undefined });
  if (sets.length) await run(c.env.DB, `UPDATE assets SET ${sets.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`, ...sets.map(([, v]) => v), id);
  return c.json({ asset: await first<AssetRow>(c.env.DB, "SELECT * FROM assets WHERE id = ?", id) });
});

assets.get("/deputy/areas", async (c) => {
  await spacesFor(c.env, c.var.user);
  try {
    return c.json({ connected: deputyReady(c.env), simulated: !deputyReady(c.env) && isDev(c.env), areas: await deputyAreas(c.env) });
  } catch (e) {
    console.error("deputy areas", e);
    return c.json({ connected: true, simulated: false, areas: [], error: "Deputy couldn't be reached." });
  }
});

assets.get("/:id", async (c) => {
  const asset = await loadAsset(c, c.req.param("id"));
  const [schedules, log, files] = await Promise.all([
    all<ScheduleRow & { task_assignee: string | null; task_status: string | null; task_due: string | null }>(
      c.env.DB,
      `SELECT s.*, t.assignee_id AS task_assignee, t.status AS task_status, t.due AS task_due FROM asset_schedules s
         LEFT JOIN tasks t ON t.id = s.current_task_id WHERE s.asset_id = ? ORDER BY s.next_due`,
      asset.id,
    ),
    all<LogRow>(c.env.DB, "SELECT * FROM asset_log WHERE asset_id = ? ORDER BY happened_on DESC, created_at DESC LIMIT 200", asset.id),
    all<FileRow>(c.env.DB, "SELECT * FROM asset_files WHERE asset_id = ? ORDER BY created_at DESC", asset.id),
  ]);
  return c.json({ asset, schedules, log, files });
});

assets.patch("/:id", async (c) => {
  const asset = await loadAsset(c, c.req.param("id"));
  const b = await c.req.json<Record<string, unknown>>();
  if (b.name !== undefined && !String(b.name).trim()) throw bad("An asset needs a name.");
  const sets = assetPatch(b);
  if (b.photo_file_id !== undefined) {
    if (b.photo_file_id && !(await first(c.env.DB, "SELECT 1 FROM asset_files WHERE id = ? AND asset_id = ?", b.photo_file_id, asset.id))) throw bad("That photo isn't on this asset.");
    sets.push(["photo_file_id", b.photo_file_id || null]);
  }
  if (sets.length) {
    sets.push(["updated_at", now()]);
    await run(c.env.DB, `UPDATE assets SET ${sets.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`, ...sets.map(([, v]) => v), asset.id);
  }
  return c.json({ asset: await first<AssetRow>(c.env.DB, "SELECT * FROM assets WHERE id = ?", asset.id) });
});

assets.delete("/:id", async (c) => {
  const asset = await loadAsset(c, c.req.param("id"));
  const files = await all<{ id: string }>(c.env.DB, "SELECT id FROM asset_files WHERE asset_id = ?", asset.id);
  if (files.length) await c.env.FILES.delete(files.map((f) => `assets/${f.id}`));
  // Open tasks stay on people's lists, but no longer point at the asset.
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE tasks SET asset_id = NULL, schedule_id = NULL WHERE asset_id = ?").bind(asset.id),
    c.env.DB.prepare("DELETE FROM asset_files WHERE asset_id = ?").bind(asset.id),
    c.env.DB.prepare("DELETE FROM asset_log WHERE asset_id = ?").bind(asset.id),
    c.env.DB.prepare("DELETE FROM asset_schedules WHERE asset_id = ?").bind(asset.id),
    c.env.DB.prepare("DELETE FROM assets WHERE id = ?").bind(asset.id),
  ]);
  return c.json({ ok: true });
});

// ---------- Schedules ----------

type ScheduleBody = Partial<Pick<ScheduleRow, "title" | "notes" | "every_n" | "every_unit" | "assign_mode" | "assignee_id" | "deputy_area_id" | "deputy_area_name" | "shift_pick" | "fallback_id" | "lead_days" | "next_due">> & { active?: boolean };

function schedulePatch(b: ScheduleBody) {
  const sets: [string, unknown][] = [];
  if (b.title !== undefined) {
    if (!String(b.title).trim()) throw bad("Say what the job is.");
    sets.push(["title", String(b.title).trim().slice(0, 300)]);
  }
  if (b.notes !== undefined) sets.push(["notes", String(b.notes).slice(0, 5000)]);
  if (b.every_n !== undefined) {
    const n = Math.round(Number(b.every_n));
    if (!(n >= 1 && n <= 365)) throw bad("How often should be between 1 and 365.");
    sets.push(["every_n", n]);
  }
  if (b.every_unit !== undefined) {
    if (!UNITS.includes(b.every_unit)) throw bad("Unknown interval.");
    sets.push(["every_unit", b.every_unit]);
  }
  if (b.assign_mode !== undefined) {
    if (!["person", "shift"].includes(b.assign_mode)) throw bad("Unknown assignment.");
    sets.push(["assign_mode", b.assign_mode]);
  }
  if (b.assignee_id !== undefined) sets.push(["assignee_id", b.assignee_id || null]);
  if (b.fallback_id !== undefined) sets.push(["fallback_id", b.fallback_id || null]);
  if (b.deputy_area_id !== undefined) sets.push(["deputy_area_id", b.deputy_area_id ? String(b.deputy_area_id) : null]);
  if (b.deputy_area_name !== undefined) sets.push(["deputy_area_name", String(b.deputy_area_name ?? "").slice(0, 200)]);
  if (b.shift_pick !== undefined) {
    if (!["first", "last"].includes(b.shift_pick)) throw bad("Unknown shift.");
    sets.push(["shift_pick", b.shift_pick]);
  }
  if (b.lead_days !== undefined) sets.push(["lead_days", Math.max(0, Math.min(365, Math.round(Number(b.lead_days) || 0)))]);
  if (b.next_due !== undefined) {
    if (!isDate(b.next_due)) throw bad("Choose when it's next due.");
    sets.push(["next_due", b.next_due]);
  }
  if (b.active !== undefined) sets.push(["active", b.active ? 1 : 0]);
  return sets;
}

async function checkPeople(env: Env, ids: (string | null | undefined)[]) {
  for (const id of ids) if (id && !(await first(env.DB, "SELECT 1 FROM users WHERE id = ? AND active = 1", id))) throw bad("That person isn't in the workspace.");
}

assets.post("/:id/schedules", async (c) => {
  const asset = await loadAsset(c, c.req.param("id"));
  const b = await c.req.json<ScheduleBody>();
  if (!String(b.title ?? "").trim()) throw bad("Say what the job is.");
  if (!isDate(b.next_due)) throw bad("Choose when it's next due.");
  await checkPeople(c.env, [b.assignee_id, b.fallback_id]);
  const id = uid();
  const ts = now();
  await run(c.env.DB, "INSERT INTO asset_schedules (id, asset_id, title, next_due, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, asset.id, String(b.title).trim(), b.next_due, c.var.user.id, ts, ts);
  const sets = schedulePatch(b);
  await run(c.env.DB, `UPDATE asset_schedules SET ${sets.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`, ...sets.map(([, v]) => v), id);
  const made = await generateDue(c.env, c.var.origin, id);
  return c.json({ schedule: await first<ScheduleRow>(c.env.DB, "SELECT * FROM asset_schedules WHERE id = ?", id), created_task: made > 0 });
});

assets.patch("/schedules/:sid", async (c) => {
  const { s } = await loadSchedule(c, c.req.param("sid"));
  const b = await c.req.json<ScheduleBody>();
  await checkPeople(c.env, [b.assignee_id, b.fallback_id]);
  const sets = schedulePatch(b);
  if (sets.length) {
    sets.push(["updated_at", now()]);
    await run(c.env.DB, `UPDATE asset_schedules SET ${sets.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`, ...sets.map(([, v]) => v), s.id);
  }
  const made = await generateDue(c.env, c.var.origin, s.id);
  return c.json({ schedule: await first<ScheduleRow>(c.env.DB, "SELECT * FROM asset_schedules WHERE id = ?", s.id), created_task: made > 0 });
});

// Make this occurrence's task now, whatever the lead time.
assets.post("/schedules/:sid/run", async (c) => {
  const { s, asset } = await loadSchedule(c, c.req.param("sid"));
  if (s.current_task_id && (await first(c.env.DB, "SELECT 1 FROM tasks WHERE id = ?", s.current_task_id))) throw bad("There's already an open task for this job.");
  const task = await createJob(c.env, c.var.origin, s, asset, londonToday());
  return c.json({ task_id: task.id, assignee_id: task.assignee_id });
});

assets.delete("/schedules/:sid", async (c) => {
  const { s } = await loadSchedule(c, c.req.param("sid"));
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE tasks SET schedule_id = NULL WHERE schedule_id = ?").bind(s.id),
    c.env.DB.prepare("DELETE FROM asset_schedules WHERE id = ?").bind(s.id),
  ]);
  return c.json({ ok: true });
});

// ---------- Log ----------

assets.post("/:id/log", async (c) => {
  const asset = await loadAsset(c, c.req.param("id"));
  const b = await c.req.json<{ kind?: string; happened_on?: string; title?: string; notes?: string; cost?: number | string | null }>();
  const kind = (LOG_KINDS as readonly string[]).includes(b.kind ?? "") ? b.kind! : "note";
  const title = String(b.title ?? "").trim();
  if (!title && !String(b.notes ?? "").trim()) throw bad("Say what happened.");
  const cost = b.cost === null || b.cost === undefined || b.cost === "" ? null : Math.round(Number(b.cost) * 100);
  if (cost !== null && !(cost >= 0 && cost < 1e10)) throw bad("The cost doesn't look right.");
  const id = uid();
  await run(
    c.env.DB,
    "INSERT INTO asset_log (id, asset_id, kind, happened_on, user_id, title, notes, cost_pence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id, asset.id, kind, isDate(b.happened_on) ? b.happened_on : londonToday(), c.var.user.id, title.slice(0, 300), String(b.notes ?? "").slice(0, 10_000), cost, now(),
  );
  if (kind === "fault" && asset.status === "active") await run(c.env.DB, "UPDATE assets SET status = 'out_of_service', updated_at = ? WHERE id = ?", now(), asset.id);
  return c.json({ log: await first<LogRow>(c.env.DB, "SELECT * FROM asset_log WHERE id = ?", id) });
});

assets.delete("/log/:lid", async (c) => {
  const row = await first<LogRow>(c.env.DB, "SELECT * FROM asset_log WHERE id = ?", c.req.param("lid"));
  if (!row) return c.json({ ok: true });
  await loadAsset(c, row.asset_id);
  await run(c.env.DB, "DELETE FROM asset_log WHERE id = ?", row.id);
  return c.json({ ok: true });
});

// ---------- Files ----------

assets.post("/:id/files", async (c) => {
  const asset = await loadAsset(c, c.req.param("id"));
  const type = (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!FILE_TYPES.includes(type)) throw bad("Upload a PDF, photo, Word or Excel file.");
  const kind = (FILE_KINDS as readonly string[]).includes(c.req.query("kind") ?? "") ? c.req.query("kind")! : type.startsWith("image/") ? "photo" : "other";
  const name = (c.req.query("name") ?? "").trim().slice(0, 200) || `${kind}.${type.split("/")[1]}`;
  const logId = c.req.query("log_id") || null;
  if (logId && !(await first(c.env.DB, "SELECT 1 FROM asset_log WHERE id = ? AND asset_id = ?", logId, asset.id))) throw bad("That log entry isn't on this asset.");
  const buf = await c.req.arrayBuffer();
  if (!buf.byteLength) throw bad("That file is empty.");
  if (buf.byteLength > MAX_FILE) throw bad("Files can be up to 25 MB.");
  const id = uid(24);
  await c.env.FILES.put(`assets/${id}`, buf, { httpMetadata: { contentType: type } });
  await run(c.env.DB, "INSERT INTO asset_files (id, asset_id, log_id, kind, name, mime, bytes, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", id, asset.id, logId, kind, name, type, buf.byteLength, c.var.user.id, now());
  if (kind === "photo" && !asset.photo_file_id) await run(c.env.DB, "UPDATE assets SET photo_file_id = ? WHERE id = ?", id, asset.id);
  return c.json({ file: await first<FileRow>(c.env.DB, "SELECT * FROM asset_files WHERE id = ?", id) });
});

assets.get("/files/:fid", async (c) => {
  const f = await first<FileRow>(c.env.DB, "SELECT * FROM asset_files WHERE id = ?", c.req.param("fid"));
  if (!f) throw notFound();
  await loadAsset(c, f.asset_id);
  const obj = await c.env.FILES.get(`assets/${f.id}`);
  if (!obj) throw notFound();
  const inline = f.mime.startsWith("image/") || f.mime === "application/pdf" || f.mime.startsWith("video/");
  return new Response(obj.body, {
    headers: {
      "Content-Type": f.mime,
      "Content-Length": String(obj.size),
      "Content-Disposition": `${inline && c.req.query("download") === undefined ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

assets.patch("/files/:fid", async (c) => {
  const f = await first<FileRow>(c.env.DB, "SELECT * FROM asset_files WHERE id = ?", c.req.param("fid"));
  if (!f) throw notFound();
  await loadAsset(c, f.asset_id);
  const b = await c.req.json<{ name?: string; kind?: string }>();
  if (b.name?.trim()) await run(c.env.DB, "UPDATE asset_files SET name = ? WHERE id = ?", b.name.trim().slice(0, 200), f.id);
  if (b.kind && (FILE_KINDS as readonly string[]).includes(b.kind)) await run(c.env.DB, "UPDATE asset_files SET kind = ? WHERE id = ?", b.kind, f.id);
  return c.json({ ok: true });
});

assets.delete("/files/:fid", async (c) => {
  const f = await first<FileRow>(c.env.DB, "SELECT * FROM asset_files WHERE id = ?", c.req.param("fid"));
  if (!f) return c.json({ ok: true });
  await loadAsset(c, f.asset_id);
  await c.env.FILES.delete(`assets/${f.id}`);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE assets SET photo_file_id = NULL WHERE photo_file_id = ?").bind(f.id),
    c.env.DB.prepare("DELETE FROM asset_files WHERE id = ?").bind(f.id),
  ]);
  return c.json({ ok: true });
});
