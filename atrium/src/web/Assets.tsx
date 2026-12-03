import { useQuery } from "@tanstack/react-query";
import { CalendarClock, Camera, Download, FileText, Image as ImageIcon, MoreHorizontal, Plus, Search, Star, Trash2, Upload, Users, Wrench } from "lucide-react";
import { Fragment, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, ApiError, dueLabel, fmtDate, invalidate, relTime, todayISO } from "./api";
import { Toolbar } from "./App";
import { Avatar, confirmDialog, Dropdown, Empty, MenuItem, PersonPill, Sheet, SpaceBadge, SpaceSelect, Spinner, toast, toastError, useApp } from "./ui";

// ---------- Types ----------

type Status = "active" | "out_of_service" | "retired";
export type Asset = {
  id: string; space_id: string; name: string; category: string; location: string; make: string; model: string; serial: string;
  supplier: string; supplier_contact: string; purchased_on: string | null; warranty_until: string | null; notes: string;
  status: Status; photo_file_id: string | null; created_by: string; created_at: number; updated_at: number;
};
type Unit = "day" | "week" | "month" | "year";
type Schedule = {
  id: string; asset_id: string; title: string; notes: string; every_n: number; every_unit: Unit; assign_mode: "person" | "shift";
  assignee_id: string | null; deputy_area_id: string | null; deputy_area_name: string; shift_pick: "first" | "last"; fallback_id: string | null;
  lead_days: number; next_due: string; last_done: string | null; active: number; current_task_id: string | null;
  task_assignee?: string | null; task_status?: string | null; task_due?: string | null;
};
type LogEntry = { id: string; schedule_id: string | null; task_id: string | null; kind: string; happened_on: string; user_id: string | null; title: string; notes: string; cost_pence: number | null; created_at: number };
type AssetFile = { id: string; log_id: string | null; kind: FileKind; name: string; mime: string; bytes: number; uploaded_by: string | null; created_at: number };
type FileKind = "photo" | "manual" | "invoice" | "certificate" | "other";
type Area = { id: string; name: string; location: string };

const STATUS: Record<Status, { label: string; cls: string }> = {
  active: { label: "In use", cls: "green" },
  out_of_service: { label: "Out of service", cls: "red" },
  retired: { label: "Retired", cls: "gray" },
};
const FILE_KINDS: { id: FileKind; label: string }[] = [
  { id: "invoice", label: "Invoice" }, { id: "manual", label: "Manual" }, { id: "photo", label: "Photo" },
  { id: "certificate", label: "Certificate" }, { id: "other", label: "Other" },
];
const LOG_KINDS: Record<string, { label: string; cls: string }> = {
  done: { label: "Done", cls: "green" }, skipped: { label: "Skipped", cls: "gray" }, service: { label: "Service", cls: "blue" },
  repair: { label: "Repair", cls: "orange" }, fault: { label: "Fault", cls: "red" }, note: { label: "Note", cls: "gray" },
};

const fileUrl = (id: string) => `/api/assets/files/${id}`;
const every = (n: number, unit: string) => (n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`);
const fmtBytes = (b: number) => (b > 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const money = (p: number) => `£${(p / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function uploadFile(assetId: string, file: File, kind: FileKind, logId?: string) {
  const qs = new URLSearchParams({ kind, name: file.name });
  if (logId) qs.set("log_id", logId);
  const res = await fetch(`/api/assets/${assetId}/files?${qs}`, {
    method: "POST", body: file, credentials: "same-origin",
    headers: { "Content-Type": file.type || "application/octet-stream" },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as any).error ?? "Upload failed.");
  return data.file as AssetFile;
}

/** Who a job goes to, in words. */
function WhoChip({ s }: { s: Schedule }) {
  const app = useApp();
  const open = s.current_task_id && s.task_status && s.task_status !== "done";
  if (open && s.task_assignee) {
    const u = app.userById.get(s.task_assignee);
    if (u) return <span className="chip"><Avatar user={u} size={16} />{u.name.split(" ")[0]}</span>;
  }
  if (s.assign_mode === "shift") return <span className="chip purple"><Users />{s.shift_pick === "first" ? "Opening" : "Closing"} shift · {s.deputy_area_name || "no area"}</span>;
  const u = s.assignee_id ? app.userById.get(s.assignee_id) : null;
  return u ? <span className="chip"><Avatar user={u} size={16} />{u.name.split(" ")[0]}</span> : <span className="chip orange">No one</span>;
}

function DueChip({ s }: { s: Schedule }) {
  if (!s.active) return <span className="chip gray">Paused</span>;
  const d = dueLabel(s.next_due);
  const cls = d.tone === "overdue" ? "red" : d.tone === "today" ? "orange" : d.tone === "soon" ? "blue" : "gray";
  return <span className={`chip ${cls}`}><CalendarClock />{d.text}</span>;
}

// ---------- Overview ----------

export function MaintenanceView() {
  const app = useApp();
  const { data, isLoading } = useQuery({ queryKey: ["assets"], queryFn: () => api<{ assets: Asset[]; schedules: Schedule[] }>("/assets") });
  const [q, setQ] = useState("");
  const [spaceId, setSpaceId] = useState("");
  const [adding, setAdding] = useState(false);
  const assetById = useMemo(() => new Map((data?.assets ?? []).map((a) => [a.id, a])), [data]);
  const list = (data?.assets ?? []).filter((a) => (!spaceId || a.space_id === spaceId) && (!q || [a.name, a.category, a.location, a.make, a.model].join(" ").toLowerCase().includes(q.toLowerCase())));
  const nextByAsset = useMemo(() => {
    const m = new Map<string, Schedule>();
    for (const s of data?.schedules ?? []) if (s.active && (!m.has(s.asset_id) || s.next_due < m.get(s.asset_id)!.next_due)) m.set(s.asset_id, s);
    return m;
  }, [data]);
  const horizon = todayISO().slice(0, 8) + "99";
  const coming = (data?.schedules ?? [])
    .filter((s) => s.active && assetById.has(s.asset_id) && (!spaceId || assetById.get(s.asset_id)!.space_id === spaceId))
    .filter((s, i) => i < 12 || s.next_due <= horizon);

  return (
    <>
      <Toolbar crumbs={<span className="crumb current">Maintenance</span>}>
        <button className="btn primary" onClick={() => setAdding(true)}><Plus />Add an asset</button>
      </Toolbar>
      <div className="scroll">
        <div className="column wide">
          <div className="view-head"><div className="grow"><h1 className="h-title">Maintenance</h1><p className="h-sub">Equipment, its upkeep and its paperwork. Recurring jobs land on the right person's task list.</p></div></div>
          <div className="bar">
            <label className="field" style={{ display: "flex", alignItems: "center", gap: 8, maxWidth: 320 }}><Search size={15} className="muted" /><input className="bare" placeholder="Search assets" value={q} onChange={(e) => setQ(e.target.value)} /></label>
            <span className="grow" />
            {app.spaces.length > 1 && (
              <select className="field" style={{ width: "auto", height: 30, fontSize: 13 }} value={spaceId} onChange={(e) => setSpaceId(e.target.value)} aria-label="Filter by business">
                <option value="">All businesses</option>
                {app.spaces.map((s) => <option key={s.id} value={s.id}>{s.icon} {s.name}</option>)}
              </select>
            )}
          </div>
          {isLoading ? <Spinner /> : !data?.assets.length ? (
            <Empty icon="🛠️" title="No assets yet">Add a coffee machine, oven or fridge, then give it a service schedule. Each time a job falls due it becomes a task for the right person.</Empty>
          ) : (
            <>
              {coming.length > 0 && (
                <div className="card" style={{ marginBottom: 18 }}>
                  <div className="card-head"><h3>Coming up</h3></div>
                  <div className="card-body">
                    {coming.map((s) => (
                      <Link key={s.id} to={`/maintenance/${s.asset_id}`} className="row-link">
                        <Wrench size={15} className="muted" />
                        <span className="t">{s.title} <span className="muted">· {assetById.get(s.asset_id)?.name}</span></span>
                        <WhoChip s={s} />
                        <DueChip s={s} />
                      </Link>
                    ))}
                  </div>
                </div>
              )}
              {!list.length ? <Empty title="Nothing matches" /> : (
                <div className="grid three">
                  {list.map((a) => {
                    const space = app.spaceById.get(a.space_id);
                    const next = nextByAsset.get(a.id);
                    return (
                      <Link key={a.id} to={`/maintenance/${a.id}`} className="note asset-card" style={{ textDecoration: "none", color: "inherit" }}>
                        <div className="asset-thumb">{a.photo_file_id ? <img src={fileUrl(a.photo_file_id)} alt="" loading="lazy" /> : <Wrench />}</div>
                        <h4>{a.name}</h4>
                        <p>{[a.category, a.location].filter(Boolean).join(" · ") || " "}</p>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {a.status !== "active" && <span className={`chip ${STATUS[a.status].cls}`}>{STATUS[a.status].label}</span>}
                          {next ? <><DueChip s={next} /><span className="chip">{next.title}</span></> : <span className="chip gray">No schedule</span>}
                        </div>
                        {app.spaces.length > 1 && <div className="ft">{space ? <><SpaceBadge space={space} size={14} />{space.name}</> : null}</div>}
                      </Link>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {adding && <AssetSheet onClose={() => setAdding(false)} defaultSpace={spaceId || app.spaces[0]?.id || null} />}
    </>
  );
}

// ---------- One asset ----------

export function AssetView() {
  const { id = "" } = useParams();
  const app = useApp();
  const nav = useNavigate();
  const { data, isLoading, error } = useQuery({
    queryKey: ["asset", id],
    queryFn: () => api<{ asset: Asset; schedules: Schedule[]; log: LogEntry[]; files: AssetFile[] }>(`/assets/${id}`),
  });
  const [editing, setEditing] = useState(false);
  const [schedule, setSchedule] = useState<Schedule | "new" | null>(null);
  const [logging, setLogging] = useState(false);
  const [kind, setKind] = useState<FileKind>("invoice");
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const refresh = () => invalidate("asset", "assets", "tasks");

  if (isLoading) return <><Toolbar /><Spinner /></>;
  if (error || !data) return <><Toolbar /><div className="center"><Empty title="Asset not found">{error instanceof Error ? error.message : null}</Empty></div></>;
  const { asset, schedules, log, files } = data;
  const space = app.spaceById.get(asset.space_id);
  const photos = files.filter((f) => f.kind === "photo");
  const docs = files.filter((f) => f.kind !== "photo");
  const totalCost = log.reduce((n, l) => n + (l.cost_pence ?? 0), 0);

  const upload = async (list: FileList | null, k: FileKind) => {
    if (!list?.length) return;
    setBusy(true);
    try {
      for (const f of Array.from(list)) await uploadFile(asset.id, f, k);
      toast(list.length === 1 ? "Uploaded" : `${list.length} files uploaded`);
      refresh();
    } catch (e) { toastError(e); } finally { setBusy(false); }
  };
  const pick = (k: FileKind) => { setKind(k); setTimeout(() => fileInput.current?.click(), 0); };
  const removeFile = async (f: AssetFile) => {
    if (!(await confirmDialog({ title: `Delete ${f.name}?`, body: "The file is removed for everyone.", action: "Delete", danger: true }))) return;
    try { await api(`/assets/files/${f.id}`, { method: "DELETE" }); refresh(); } catch (e) { toastError(e); }
  };
  const removeAsset = async () => {
    if (!(await confirmDialog({ title: `Delete ${asset.name}?`, body: "Its schedules, history and files are deleted. Open tasks stay on people's lists.", action: "Delete", danger: true }))) return;
    try { await api(`/assets/${asset.id}`, { method: "DELETE" }); invalidate("assets"); nav("/maintenance"); } catch (e) { toastError(e); }
  };
  const removeLog = async (l: LogEntry) => {
    if (!(await confirmDialog({ title: "Delete this entry?", action: "Delete", danger: true }))) return;
    try { await api(`/assets/log/${l.id}`, { method: "DELETE" }); refresh(); } catch (e) { toastError(e); }
  };

  const details: [string, ReactNode][] = ([
    ["Business", space ? <><SpaceBadge space={space} size={14} />&nbsp;{space.name}</> : null],
    ["Category", asset.category], ["Location", asset.location],
    ["Make / model", [asset.make, asset.model].filter(Boolean).join(" ")], ["Serial no.", asset.serial],
    ["Supplier", asset.supplier], ["Supplier contact", asset.supplier_contact],
    ["Bought", asset.purchased_on ? fmtDate(asset.purchased_on) : ""],
    ["Warranty until", asset.warranty_until ? <span className={asset.warranty_until < todayISO() ? "muted" : ""}>{fmtDate(asset.warranty_until)}{asset.warranty_until < todayISO() ? " (expired)" : ""}</span> : ""],
    ["Spent on upkeep", totalCost ? money(totalCost) : ""],
  ] as [string, ReactNode][]).filter(([, v]) => v);

  return (
    <>
      <Toolbar crumbs={<><Link className="crumb" to="/maintenance">Maintenance</Link><span className="crumb-sep">›</span><span className="crumb current">{asset.name}</span></>}>
        <button className="btn" onClick={() => setLogging(true)}><Plus />Log a repair or service</button>
        <button className="btn" onClick={() => setEditing(true)}>Edit</button>
        <Dropdown width={200} placement="bottom-end" trigger={({ onClick }) => <button className="icon-btn" aria-label="More" onClick={onClick}><MoreHorizontal /></button>}>
          {(close) => <MenuItem icon={<Trash2 />} danger onClick={() => { close(); removeAsset(); }}>Delete asset</MenuItem>}
        </Dropdown>
      </Toolbar>
      <input ref={fileInput} type="file" hidden multiple accept={kind === "photo" ? "image/*" : "application/pdf,image/*,.doc,.docx,.xls,.xlsx,.csv,.txt,video/*"} onChange={(e) => { upload(e.target.files, kind); e.target.value = ""; }} />
      <div className="scroll">
        <div className="column wide">
          <div className="asset-head">
            <button className="asset-photo" onClick={() => pick("photo")} aria-label="Add a photo">
              {asset.photo_file_id ? <img src={fileUrl(asset.photo_file_id)} alt="" /> : <><Camera /><span>Add photo</span></>}
            </button>
            <div style={{ flex: 1, minWidth: 0 }}>
              <h1 className="h-title">{asset.name}</h1>
              <p className="h-sub">{[asset.category, asset.location].filter(Boolean).join(" · ")}</p>
              <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap" }}>
                <span className={`chip ${STATUS[asset.status].cls}`}>{STATUS[asset.status].label}</span>
                {asset.status === "out_of_service" && <button className="chip" onClick={async () => { await api(`/assets/${asset.id}`, { method: "PATCH", body: { status: "active" } }); refresh(); }}>Mark as back in use</button>}
              </div>
            </div>
          </div>

          <div className="grid two" style={{ alignItems: "start" }}>
            <div>
              <div className="card" style={{ marginBottom: 14 }}>
                <div className="card-head"><h3>Schedules</h3><button className="btn quiet" onClick={() => setSchedule("new")}><Plus />Add</button></div>
                <div className="card-body">
                  {!schedules.length && <div className="muted" style={{ padding: "6px 8px 10px", fontSize: 13.5 }}>No recurring jobs yet. Add one, for example a six-monthly service booked by one person, or a weekly deep clean by whoever is on the closing shift.</div>}
                  {schedules.map((s) => (
                    <button key={s.id} className="row-link" style={{ textAlign: "left", flexWrap: "wrap" }} onClick={() => setSchedule(s)}>
                      <span className="t" style={{ minWidth: 160 }}>
                        {s.title}
                        <span className="muted" style={{ display: "block", fontSize: 12.5 }}>
                          {every(s.every_n, s.every_unit)}{s.last_done ? ` · last done ${fmtDate(s.last_done)}` : ""}{s.current_task_id && s.task_status !== "done" ? " · task open" : ""}
                        </span>
                      </span>
                      <WhoChip s={s} />
                      <DueChip s={s} />
                    </button>
                  ))}
                </div>
              </div>

              <div className="card">
                <div className="card-head">
                  <h3>Documents</h3>
                  {busy && <Spinner />}
                  <Dropdown width={190} placement="bottom-end" trigger={({ onClick }) => <button className="btn quiet" onClick={onClick}><Upload />Upload</button>}>
                    {(close) => FILE_KINDS.map((k) => <MenuItem key={k.id} onClick={() => { close(); pick(k.id); }}>{k.label}</MenuItem>)}
                  </Dropdown>
                </div>
                <div className="card-body">
                  {!files.length && <div className="muted" style={{ padding: "6px 8px 10px", fontSize: 13.5 }}>Keep the manual, invoices, warranty and service certificates here.</div>}
                  {photos.length > 0 && (
                    <div className="asset-photos">
                      {photos.map((f) => (
                        <div key={f.id} className="asset-photo-tile">
                          <a href={fileUrl(f.id)} target="_blank" rel="noreferrer"><img src={fileUrl(f.id)} alt={f.name} loading="lazy" /></a>
                          <div className="acts">
                            {asset.photo_file_id !== f.id && <button className="icon-btn sm" title="Use as main photo" onClick={async () => { await api(`/assets/${asset.id}`, { method: "PATCH", body: { photo_file_id: f.id } }); refresh(); }}><Star /></button>}
                            <button className="icon-btn sm" title="Delete" onClick={() => removeFile(f)}><Trash2 /></button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  {docs.map((f) => (
                    <div key={f.id} className="row-link">
                      {f.mime.startsWith("image/") ? <ImageIcon size={15} className="muted" /> : <FileText size={15} className="muted" />}
                      <a className="t" href={fileUrl(f.id)} target="_blank" rel="noreferrer" style={{ color: "inherit" }}>{f.name}</a>
                      <span className="chip">{FILE_KINDS.find((k) => k.id === f.kind)?.label}</span>
                      <span className="m">{fmtBytes(f.bytes)} · {relTime(f.created_at)}</span>
                      <a className="icon-btn sm" href={`${fileUrl(f.id)}?download`} aria-label="Download"><Download /></a>
                      <button className="icon-btn sm" aria-label="Delete" onClick={() => removeFile(f)}><Trash2 /></button>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div>
              {details.length > 0 && (
                <div className="card" style={{ marginBottom: 14 }}>
                  <div className="card-head"><h3>Details</h3></div>
                  <div className="card-body" style={{ padding: "0 16px 10px" }}>
                    <div className="props" style={{ gridTemplateColumns: "130px minmax(0,1fr)", margin: 0 }}>
                      {details.map(([k, v]) => <Fragment key={k}><div className="k">{k}</div><div className="v" style={{ background: "none" }}>{v}</div></Fragment>)}
                    </div>
                    {asset.notes && <p style={{ whiteSpace: "pre-wrap", fontSize: 13.5, color: "var(--text-2)", marginTop: 8 }}>{asset.notes}</p>}
                  </div>
                </div>
              )}
              <div className="card">
                <div className="card-head"><h3>History</h3></div>
                <div className="card-body">
                  {!log.length && <div className="muted" style={{ padding: "6px 8px 10px", fontSize: 13.5 }}>Completed jobs, repairs and faults are listed here.</div>}
                  {log.map((l) => {
                    const who = l.user_id ? app.userById.get(l.user_id) : null;
                    const k = LOG_KINDS[l.kind] ?? LOG_KINDS.note;
                    const attached = files.filter((f) => f.log_id === l.id);
                    return (
                      <div key={l.id} className="log-row">
                        <span className={`chip ${k.cls}`}>{k.label}</span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 14 }}>{l.title || l.notes.split("\n")[0]}{l.cost_pence !== null && <span className="muted"> · {money(l.cost_pence)}</span>}</div>
                          {l.title && l.notes && <div className="muted" style={{ fontSize: 13, whiteSpace: "pre-wrap" }}>{l.notes}</div>}
                          {attached.map((f) => <a key={f.id} href={fileUrl(f.id)} target="_blank" rel="noreferrer" className="chip blue" style={{ marginTop: 4, marginRight: 4 }}><FileText />{f.name}</a>)}
                          <div className="muted" style={{ fontSize: 12 }}>{fmtDate(l.happened_on)}{who ? ` · ${who.name}` : ""}</div>
                        </div>
                        {(l.kind !== "done" && l.kind !== "skipped") && <button className="icon-btn sm" aria-label="Delete entry" onClick={() => removeLog(l)}><Trash2 /></button>}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      {editing && <AssetSheet asset={asset} onClose={() => setEditing(false)} />}
      {schedule && <ScheduleSheet asset={asset} schedule={schedule === "new" ? undefined : schedule} onClose={() => setSchedule(null)} />}
      {logging && <LogSheet asset={asset} onClose={() => setLogging(false)} />}
    </>
  );
}

// ---------- Sheets ----------

function AssetSheet({ asset, onClose, defaultSpace }: { asset?: Asset; onClose: () => void; defaultSpace?: string | null }) {
  const nav = useNavigate();
  const [f, setF] = useState({
    name: asset?.name ?? "", category: asset?.category ?? "", location: asset?.location ?? "", make: asset?.make ?? "", model: asset?.model ?? "",
    serial: asset?.serial ?? "", supplier: asset?.supplier ?? "", supplier_contact: asset?.supplier_contact ?? "",
    purchased_on: asset?.purchased_on ?? "", warranty_until: asset?.warranty_until ?? "", notes: asset?.notes ?? "", status: asset?.status ?? "active",
  });
  const [space, setSpace] = useState<string | null>(asset?.space_id ?? defaultSpace ?? null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    try {
      if (asset) await api(`/assets/${asset.id}`, { method: "PATCH", body: f });
      else {
        const r = await api<{ asset: Asset }>("/assets", { body: { ...f, space_id: space } });
        nav(`/maintenance/${r.asset.id}`);
      }
      invalidate("assets", "asset");
      onClose();
    } catch (e) { toastError(e); }
  };
  const field = (k: keyof typeof f, label: string, placeholder = "", type = "text") => (
    <div className="form-row" style={{ flex: 1, minWidth: 0 }}><label className="label">{label}</label><input className="field" type={type} placeholder={placeholder} value={f[k]} onChange={set(k)} /></div>
  );
  return (
    <Sheet title={asset ? "Edit asset" : "Add an asset"} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={!f.name.trim() || (!asset && !space)} onClick={save}>{asset ? "Save" : "Add"}</button>
    </>}>
      <div className="form-row"><label className="label">Name</label><input className="field" placeholder="e.g. La Marzocco espresso machine" value={f.name} autoFocus={!asset} onChange={set("name")} /></div>
      {!asset && <div className="form-row"><label className="label">Business</label><SpaceSelect value={space} onChange={setSpace} privateLabel={null} /></div>}
      <div style={{ display: "flex", gap: 10 }}>{field("category", "Category", "Coffee, Refrigeration…")}{field("location", "Where it is", "Shop counter")}</div>
      <div style={{ display: "flex", gap: 10 }}>{field("make", "Make")}{field("model", "Model")}{field("serial", "Serial no.")}</div>
      <div style={{ display: "flex", gap: 10 }}>{field("supplier", "Supplier / engineer")}{field("supplier_contact", "Their contact", "Phone or email")}</div>
      <div style={{ display: "flex", gap: 10 }}>{field("purchased_on", "Bought", "", "date")}{field("warranty_until", "Warranty until", "", "date")}</div>
      {asset && (
        <div className="form-row"><label className="label">Status</label>
          <select className="field" value={f.status} onChange={set("status")}>{(Object.keys(STATUS) as Status[]).map((s) => <option key={s} value={s}>{STATUS[s].label}</option>)}</select>
        </div>
      )}
      <div className="form-row"><label className="label">Notes</label><textarea className="field" rows={3} placeholder="Settings, quirks, where the spare parts are…" value={f.notes} onChange={set("notes")} /></div>
    </Sheet>
  );
}

function ScheduleSheet({ asset, schedule: s, onClose }: { asset: Asset; schedule?: Schedule; onClose: () => void }) {
  const app = useApp();
  const [title, setTitle] = useState(s?.title ?? "");
  const [notes, setNotes] = useState(s?.notes ?? "");
  const [n, setN] = useState(String(s?.every_n ?? 1));
  const [unit, setUnit] = useState<Unit>(s?.every_unit ?? "month");
  const [nextDue, setNextDue] = useState(s?.next_due ?? todayISO());
  const [mode, setMode] = useState<"person" | "shift">(s?.assign_mode ?? "person");
  const [assignee, setAssignee] = useState<string | null>(s?.assignee_id ?? app.me.id);
  const [lead, setLead] = useState(String(s?.lead_days ?? 0));
  const [areaId, setAreaId] = useState(s?.deputy_area_id ?? "");
  const [pickShift, setPickShift] = useState<"first" | "last">(s?.shift_pick ?? "last");
  const [fallback, setFallback] = useState<string | null>(s?.fallback_id ?? null);
  const [active, setActive] = useState(s ? !!s.active : true);
  const areas = useQuery({ queryKey: ["deputy-areas"], queryFn: () => api<{ connected: boolean; simulated: boolean; areas: Area[]; error?: string }>("/assets/deputy/areas"), enabled: mode === "shift", staleTime: 600_000 });
  const area = areas.data?.areas.find((a) => a.id === areaId);

  const body = () => ({
    title, notes, every_n: Number(n), every_unit: unit, next_due: nextDue, assign_mode: mode, assignee_id: assignee,
    lead_days: Number(lead) || 0, deputy_area_id: areaId || null, deputy_area_name: area ? `${area.name}${area.location ? ` (${area.location})` : ""}` : s?.deputy_area_name ?? "",
    shift_pick: pickShift, fallback_id: fallback, active,
  });
  const save = async () => {
    try {
      const r = s
        ? await api<{ created_task: boolean }>(`/assets/schedules/${s.id}`, { method: "PATCH", body: body() })
        : await api<{ created_task: boolean }>(`/assets/${asset.id}/schedules`, { body: body() });
      if (r.created_task) toast("It's due, so a task has been created");
      invalidate("asset", "assets", "tasks");
      onClose();
    } catch (e) { toastError(e); }
  };
  const runNow = async () => {
    try {
      const r = await api<{ assignee_id: string | null }>(`/assets/schedules/${s!.id}/run`, { body: {} });
      const who = r.assignee_id ? app.userById.get(r.assignee_id)?.name : null;
      toast(who ? `Task created for ${who}` : "Task created, but nobody could be assigned");
      invalidate("asset", "assets", "tasks");
      onClose();
    } catch (e) { toastError(e); }
  };
  const remove = async () => {
    if (!(await confirmDialog({ title: `Delete “${s!.title}”?`, body: "No more tasks will be made for it. The history stays.", action: "Delete", danger: true }))) return;
    try { await api(`/assets/schedules/${s!.id}`, { method: "DELETE" }); invalidate("asset", "assets"); onClose(); } catch (e) { toastError(e); }
  };
  const ok = title.trim() && Number(n) >= 1 && nextDue && (mode === "person" ? true : !!areaId || !!fallback);

  return (
    <Sheet title={s ? "Schedule" : `New schedule for ${asset.name}`} onClose={onClose} footer={<>
      {s && <button className="btn quiet danger" style={{ marginRight: "auto" }} onClick={remove}><Trash2 />Delete</button>}
      {s && !(s.current_task_id && s.task_status && s.task_status !== "done") && <button className="btn" onClick={runNow}>Create task now</button>}
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={!ok} onClick={save}>Save</button>
    </>}>
      <div className="form-row"><label className="label">Job</label><input className="field" placeholder="e.g. Book engineer service, Deep clean" value={title} autoFocus={!s} onChange={(e) => setTitle(e.target.value)} /></div>
      <div style={{ display: "flex", gap: 10, alignItems: "flex-end" }}>
        <div className="form-row" style={{ flex: 1 }}><label className="label">How often</label>
          <div style={{ display: "flex", gap: 8 }}>
            <input className="field" type="number" min={1} max={365} style={{ width: 80 }} value={n} onChange={(e) => setN(e.target.value)} aria-label="Every" />
            <select className="field" value={unit} onChange={(e) => setUnit(e.target.value as Unit)} aria-label="Unit">
              {(["day", "week", "month", "year"] as Unit[]).map((u) => <option key={u} value={u}>{Number(n) === 1 ? u : u + "s"}</option>)}
            </select>
          </div>
        </div>
        <div className="form-row" style={{ flex: 1 }}><label className="label">Next due</label><input className="field" type="date" value={nextDue} onChange={(e) => setNextDue(e.target.value)} /></div>
      </div>
      <div className="form-row"><label className="label">Who does it</label>
        <div className="segmented">
          <button className={mode === "person" ? "on" : ""} onClick={() => setMode("person")}>A named person</button>
          <button className={mode === "shift" ? "on" : ""} onClick={() => setMode("shift")}>Whoever is on shift</button>
        </div>
      </div>
      {mode === "person" ? (
        <div className="card inset" style={{ padding: "12px 14px", marginBottom: 16 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}><span className="label" style={{ margin: 0, width: 110 }}>Person</span><PersonPill id={assignee} onChange={setAssignee} /></div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span className="label" style={{ margin: 0, width: 110 }}>Heads-up</span>
            <input className="field" type="number" min={0} max={365} style={{ width: 80 }} value={lead} onChange={(e) => setLead(e.target.value)} aria-label="Days before" />
            <span className="muted" style={{ fontSize: 13 }}>days before it's due, the task appears (time to book an engineer)</span>
          </div>
        </div>
      ) : (
        <div className="card inset" style={{ padding: "12px 14px", marginBottom: 16 }}>
          {areas.isLoading ? <Spinner /> : !areas.data?.connected && !areas.data?.simulated ? (
            <div className="banner warn" style={{ margin: "0 0 10px" }}>Deputy isn't connected to Atrium yet, so these jobs will go to the fallback person.</div>
          ) : null}
          {areas.data?.simulated && <div className="banner" style={{ margin: "0 0 10px" }}>Development: the rota is simulated from the business's members.</div>}
          {areas.data?.error && <div className="banner warn" style={{ margin: "0 0 10px" }}>{areas.data.error}</div>}
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
            <span className="label" style={{ margin: 0, width: 110 }}>Deputy area</span>
            <select className="field" value={areaId} onChange={(e) => setAreaId(e.target.value)}>
              <option value="">Choose an area</option>
              {areaId && !area && <option value={areaId}>{s?.deputy_area_name || areaId}</option>}
              {(areas.data?.areas ?? []).map((a) => <option key={a.id} value={a.id}>{a.location ? `${a.location} · ` : ""}{a.name}</option>)}
            </select>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
            <span className="label" style={{ margin: 0, width: 110 }}>Shift</span>
            <div className="segmented">
              <button className={pickShift === "first" ? "on" : ""} onClick={() => setPickShift("first")}>Opening</button>
              <button className={pickShift === "last" ? "on" : ""} onClick={() => setPickShift("last")}>Closing</button>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span className="label" style={{ margin: 0, width: 110 }}>If nobody's on</span><PersonPill id={fallback} placeholder="Fallback person" onChange={setFallback} />
          </div>
          <p className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>On the day it's due, at 8am, Atrium checks the Deputy rota and gives the task to the person on that shift, matched by email or name.</p>
        </div>
      )}
      <div className="form-row"><label className="label">Instructions</label><textarea className="field" rows={3} placeholder="Steps, products to use, who to call…" value={notes} onChange={(e) => setNotes(e.target.value)} /></div>
      {s && <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13.5 }}><input type="checkbox" className="check" checked={active} onChange={(e) => setActive(e.target.checked)} />Active (untick to pause)</label>}
    </Sheet>
  );
}

function LogSheet({ asset, onClose }: { asset: Asset; onClose: () => void }) {
  const [kind, setKind] = useState("repair");
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [date, setDate] = useState(todayISO());
  const [cost, setCost] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try {
      const r = await api<{ log: LogEntry }>(`/assets/${asset.id}/log`, { body: { kind, title, notes, happened_on: date, cost: cost || null } });
      for (const f of files) await uploadFile(asset.id, f, f.type.startsWith("image/") ? "photo" : "invoice", r.log.id);
      invalidate("asset", "assets");
      onClose();
    } catch (e) { toastError(e); } finally { setSaving(false); }
  };
  return (
    <Sheet title={`Log for ${asset.name}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={saving || (!title.trim() && !notes.trim())} onClick={save}>{saving ? "Saving…" : "Save"}</button>
    </>}>
      <div className="form-row">
        <div className="segmented">
          {(["repair", "service", "fault", "note"] as const).map((k) => <button key={k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>{LOG_KINDS[k].label}</button>)}
        </div>
        {kind === "fault" && asset.status === "active" && <p className="muted" style={{ fontSize: 12.5, marginTop: 6 }}>The asset will be marked out of service.</p>}
      </div>
      <div className="form-row"><input className="field" placeholder={kind === "fault" ? "What's wrong?" : "What was done?"} value={title} autoFocus onChange={(e) => setTitle(e.target.value)} /></div>
      <div style={{ display: "flex", gap: 10 }}>
        <div className="form-row" style={{ flex: 1 }}><label className="label">Date</label><input className="field" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
        <div className="form-row" style={{ flex: 1 }}><label className="label">Cost (£)</label><input className="field" inputMode="decimal" placeholder="0.00" value={cost} onChange={(e) => setCost(e.target.value.replace(/[^0-9.]/g, ""))} /></div>
      </div>
      <div className="form-row"><textarea className="field" rows={3} placeholder="Details, engineer's name, parts replaced…" value={notes} onChange={(e) => setNotes(e.target.value)} /></div>
      <div className="form-row">
        <label className="btn" style={{ cursor: "pointer" }}><Upload />Attach invoice or photo<input type="file" hidden multiple accept="application/pdf,image/*,.doc,.docx,.xls,.xlsx" onChange={(e) => { setFiles([...files, ...Array.from(e.target.files ?? [])]); e.target.value = ""; }} /></label>
        {files.map((f, i) => <span key={i} className="chip" style={{ marginLeft: 6 }}><FileText />{f.name}<button onClick={() => setFiles(files.filter((_, j) => j !== i))} aria-label="Remove">×</button></span>)}
      </div>
    </Sheet>
  );
}
