import { isDev, type Env } from "./env";

/**
 * Read-only Deputy access, used to give a maintenance job to whoever is on shift.
 * Needs DEPUTY_BASE_URL (e.g. https://abc123.uk.deputy.com) and a permanent DEPUTY_TOKEN.
 * Without them, shift-based jobs go to their fallback person (in dev mode a rota is simulated).
 */

export const deputyReady = (env: Env) => !!(env.DEPUTY_TOKEN && env.DEPUTY_BASE_URL);

type Search = Record<string, { field: string; type: string; data: unknown }>;

async function query<T = Record<string, any>>(env: Env, resource: string, search: Search, max = 500): Promise<T[]> {
  const base = (env.DEPUTY_BASE_URL ?? "").replace(/\/+$/, "");
  const out: T[] = [];
  for (let start = 0; ; start += max) {
    const res = await fetch(`${base}/api/v1/resource/${resource}/QUERY`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.DEPUTY_TOKEN}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ search, max, start }),
    });
    if (!res.ok) throw new Error(`Deputy ${resource} → ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const page = (await res.json()) as T[];
    out.push(...page);
    if (page.length < max || out.length >= 2000) return out;
  }
}

export type DeputyArea = { id: string; name: string; location: string };

const SAMPLE_AREAS: DeputyArea[] = [
  { id: "dev-1", name: "Production", location: "Sample location" },
  { id: "dev-2", name: "Shop", location: "Sample location" },
];

export async function deputyAreas(env: Env): Promise<DeputyArea[]> {
  if (!deputyReady(env)) return isDev(env) ? SAMPLE_AREAS : [];
  const [areas, companies] = await Promise.all([
    query(env, "OperationalUnit", { s1: { field: "Active", type: "eq", data: true } }),
    query(env, "Company", { s1: { field: "Active", type: "eq", data: true } }),
  ]);
  const loc = new Map(companies.map((c) => [Number(c.Id), String(c.CompanyName ?? c.Name ?? "")]));
  return areas
    .map((a) => ({ id: String(a.Id), name: String(a.OperationalUnitName ?? a.Name ?? `Area ${a.Id}`), location: loc.get(Number(a.Company)) ?? "" }))
    .sort((a, b) => (a.location + a.name).localeCompare(b.location + b.name));
}

export type Shift = { start: number; end: number; name: string; email: string };

/** Rostered shifts in one Deputy area on one date (YYYY-MM-DD), published ones preferred. */
export async function shiftsOn(env: Env, date: string, areaId: string): Promise<Shift[]> {
  const rows = (await query(env, "Roster", {
    s1: { field: "Date", type: "ge", data: date },
    s2: { field: "Date", type: "le", data: date },
  })).filter((r) => String(r.OperationalUnit) === areaId && Number(r.Employee) > 0);
  const published = rows.filter((r) => r.Published === true);
  const use = published.length ? published : rows;
  if (!use.length) return [];
  const empIds = [...new Set(use.map((r) => Number(r.Employee)))];
  const emps = await query(env, "Employee", { s1: { field: "Id", type: "in", data: empIds } });
  const contactIds = [...new Set(emps.map((e) => Number(e.Contact)).filter((n) => n > 0))];
  const contacts = contactIds.length ? await query(env, "Contact", { s1: { field: "Id", type: "in", data: contactIds } }) : [];
  const emailOf = new Map(contacts.map((c) => [Number(c.Id), String(c.Email ?? c.Email1 ?? "").trim().toLowerCase()]));
  const byEmp = new Map(emps.map((e) => [Number(e.Id), {
    name: String(e.DisplayName ?? `${e.FirstName ?? ""} ${e.LastName ?? ""}`).trim(),
    email: emailOf.get(Number(e.Contact)) ?? "",
  }]));
  return use.map((r) => ({
    start: Number(r.StartTime) * 1000,
    end: Number(r.EndTime) * 1000,
    name: byEmp.get(Number(r.Employee))?.name ?? "",
    email: byEmp.get(Number(r.Employee))?.email ?? "",
  }));
}

export const hhmm = (ms: number) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
