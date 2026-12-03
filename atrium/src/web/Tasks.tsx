import { AlertCircle, Bell, ChevronRight, Mic, Paperclip, Plus, Share, Trash2, Wrench, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { addDays, api, dueLabel, invalidate, qc, todayISO, useTasks, type Boot, type Task, type User } from "./api";
import { Toolbar } from "./App";
import { CommentThread } from "./PageView";
import { holdTaskChange, isOffline, pushState, turnOnPush, type PushState } from "./phone";
import { Avatar, AutoText, AvatarStack, Dropdown, Empty, PersonList, Sheet, SpaceBadge, SpaceSelect, Spinner, toast, toastError, useApp } from "./ui";

/** Applies a change to a task everywhere it is cached, then saves it. */
export async function patchTask(id: string, patch: Partial<Task>) {
  const me = qc.getQueryData<Boot>(["boot"])?.user.id;
  qc.setQueriesData<Task[]>({ queryKey: ["tasks"] }, (list) => list?.map((t) => {
    if (t.id !== id) return t;
    const next = { ...t, ...patch };
    if (patch.status) {
      // Owners tick their own part; the task as a whole is done when they all have.
      const mine = me && t.assignee_ids?.includes(me);
      if (mine && t.assignee_ids!.length > 1) {
        const done = new Set(t.done_ids ?? []);
        if (patch.status === "done") done.add(me!); else done.delete(me!);
        next.done_ids = [...done];
        next.status = done.size === t.assignee_ids!.length ? "done" : patch.status === "done" ? t.status : patch.status;
      } else if (mine) next.done_ids = patch.status === "done" ? [me!] : [];
      next.completed_at = next.status === "done" ? Date.now() : null;
    }
    return next;
  }));
  try {
    await api(`/tasks/${id}`, { method: "PATCH", body: patch });
  } catch (e) {
    if (isOffline(e)) {
      // No connection: keep the change on this device and send it when there is one.
      holdTaskChange(id, patch as Record<string, unknown>);
      toast("Saved on this device. It will sync when you're back online.");
      return;
    }
    toastError(e);
  }
  invalidate("tasks");
}

/**
 * A one-line prompt at the top of the task list: switch notifications on, or, on an iPhone
 * in Safari, how to put the app on the Home Screen (where notifications become available).
 */
export function PhonePrompt() {
  const [state, setState] = useState<PushState | null>(null);
  const [hidden, setHidden] = useState(() => localStorage.getItem("atrium.prompt.hidden") === "1");
  useEffect(() => { pushState().then(setState).catch(() => setState("unsupported")); }, []);
  if (hidden || (state !== "off" && state !== "needs-install")) return null;
  const hide = () => { localStorage.setItem("atrium.prompt.hidden", "1"); setHidden(true); };
  const on = async () => {
    try {
      const next = await turnOnPush();
      setState(next);
      if (next === "on") toast("Notifications are on for this device");
      else toast("Notifications are blocked. Allow them for this app in your device's settings.");
    } catch (e) { toastError(e); }
  };
  return (
    <div className="banner phone-prompt">
      {state === "off" ? <Bell /> : <Share />}
      <span>{state === "off" ? "Get a notification when you're given a task or one is due." : "Use this as an app: tap Share, then Add to Home Screen."}</span>
      {state === "off" && <button className="btn" onClick={on}>Turn on</button>}
      <button className="icon-btn" aria-label="Dismiss" onClick={hide}><X /></button>
    </div>
  );
}

/** Done for this person: owners go by their own tick, everyone else by the task as a whole. */
export const taskDone = (t: Task, meId: string) => (t.assignee_ids?.includes(meId) ? !!t.done_ids?.includes(meId) : t.status === "done");

/** The people a task is given to. Each ticks their own part; it's done when all have. */
function Owners({ task, onChange }: { task: Task; onChange: (ids: string[]) => void }) {
  const app = useApp();
  const ids = task.assignee_ids ?? (task.assignee_id ? [task.assignee_id] : []);
  const toggle = (id: string | null) => {
    if (!id) return;
    onChange(ids.includes(id) ? ids.filter((x) => x !== id) : ids.length < 10 ? [...ids, id] : ids);
  };
  return (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
      {ids.map((id) => {
        const u = app.userById.get(id);
        const done = task.done_ids?.includes(id);
        return (
          <span key={id} className="chip" title={done ? "Has finished their part" : "Still to do"}>
            <Avatar user={u} size={18} />{u?.name.split(" ")[0] ?? "Someone"}{ids.length > 1 && done ? " ✓" : ""}
            <button className="icon-btn sm" onClick={() => toggle(id)} aria-label={`Remove ${u?.name ?? "person"}`} style={{ marginLeft: 2 }}>×</button>
          </span>
        );
      })}
      <Dropdown width={250} trigger={({ onClick }) => <button className="chip" onClick={onClick}>{ids.length ? "+ Add" : "Assign"}</button>}>
        {() => <PersonList value={ids} multi onPick={toggle} />}
      </Dropdown>
    </div>
  );
}

export function TaskRow({ task, onOpen, showAssignee, showSpace }: { task: Task; onOpen: (id: string) => void; showAssignee?: boolean; showSpace?: boolean }) {
  const app = useApp();
  const done = taskDone(task, app.me.id);
  const due = task.due && !done ? dueLabel(task.due) : null;
  const space = task.space_id ? app.spaceById.get(task.space_id) : null;
  const owners = (task.assignee_ids ?? (task.assignee_id ? [task.assignee_id] : [])).map((id) => app.userById.get(id)).filter(Boolean) as User[];
  return (
    <div className={`task ${done ? "done" : ""}`}>
      <input type="checkbox" className="check" aria-label={done ? "Mark as not done" : "Mark as done"} checked={done} onChange={(e) => patchTask(task.id, { status: e.target.checked ? "done" : "todo" })} />
      <div className="t" onClick={() => onOpen(task.id)}>{task.title}</div>
      <div className="meta">
        {task.needs_owner && task.status !== "done" && <span className="chip orange" title="It wasn't clear in the meeting who owns this"><AlertCircle />Check owner</span>}
        {task.status === "doing" && <span className="chip blue">In progress</span>}
        {showSpace && space && <span className="chip" style={{ background: "transparent", padding: 0 }}><SpaceBadge space={space} size={16} /></span>}
        {due && <span className={`due ${due.tone}`}>{due.text}</span>}
        {owners.length > 1 && <span className="chip" title="Each person ticks their own part">{task.done_ids?.length ?? 0} of {owners.length} done</span>}
        {showAssignee && (owners.length ? <AvatarStack users={owners} size={20} /> : <span className="avatar more" style={{ width: 20, height: 20, fontSize: 10 }}>?</span>)}
      </div>
    </div>
  );
}

function group(tasks: Task[], meId: string) {
  const t = todayISO();
  const week = addDays(t, 7);
  const g = { overdue: [] as Task[], today: [] as Task[], week: [] as Task[], later: [] as Task[], none: [] as Task[], done: [] as Task[] };
  for (const x of tasks) {
    if (taskDone(x, meId)) g.done.push(x);
    else if (!x.due) g.none.push(x);
    else if (x.due < t) g.overdue.push(x);
    else if (x.due === t) g.today.push(x);
    else if (x.due < week) g.week.push(x);
    else g.later.push(x);
  }
  return g;
}

/** Tasks grouped by when they are due, with completed ones tucked away. */
export function TaskGroups({ tasks, onOpen, showAssignee, showSpace }: { tasks: Task[]; onOpen: (id: string) => void; showAssignee?: boolean; showSpace?: boolean }) {
  const app = useApp();
  const g = useMemo(() => group(tasks, app.me.id), [tasks]);
  const [showDone, setShowDone] = useState(false);
  const section = (label: string, list: Task[], cls = "") =>
    list.length > 0 && (
      <div className="task-group">
        <h4 className={cls}>{label}<span className="n">{list.length}</span></h4>
        {list.map((t) => <TaskRow key={t.id} task={t} onOpen={onOpen} showAssignee={showAssignee} showSpace={showSpace} />)}
      </div>
    );
  return (
    <>
      {section("Overdue", g.overdue, "overdue")}
      {section("Today", g.today)}
      {section("Next 7 days", g.week)}
      {section("Later", g.later)}
      {section("No date", g.none)}
      {g.done.length > 0 && (
        <div className="task-group">
          <h4><button className="btn quiet" style={{ height: 24, padding: "0 6px", marginLeft: -6 }} onClick={() => setShowDone((s) => !s)}>
            <ChevronRight style={{ transform: showDone ? "rotate(90deg)" : undefined, transition: "transform 200ms" }} />Completed<span className="n" style={{ marginLeft: 6 }}>{g.done.length}</span>
          </button></h4>
          {showDone && g.done.map((t) => <TaskRow key={t.id} task={t} onOpen={onOpen} showAssignee={showAssignee} showSpace={showSpace} />)}
        </div>
      )}
    </>
  );
}

export function QuickAdd({ defaults, placeholder = "New task" }: { defaults: Partial<Task>; placeholder?: string }) {
  const [v, setV] = useState("");
  const add = async () => {
    const title = v.trim();
    if (!title) return;
    setV("");
    try { await api("/tasks", { body: { title, ...defaults } }); invalidate("tasks"); } catch (e) { toastError(e); setV(title); }
  };
  return (
    <div className="quick-add">
      <span className="plus"><Plus /></span>
      <input className="bare" placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
      {v.trim() && <button className="btn primary" style={{ height: 28 }} onClick={add}>Add</button>}
    </div>
  );
}

const DAY = 86_400_000;
/** Open, and either untouched for 60 days or more than 30 days overdue. */
function isStale(t: Task) {
  if (t.status === "done") return false;
  const overdue = t.due ? Date.now() - Date.parse(t.due) > 30 * DAY : false;
  return overdue || Date.now() - t.updated_at > 60 * DAY;
}

export function TasksView() {
  const app = useApp();
  const [params, setParams] = useSearchParams();
  const [scope, setScope] = useState<"mine" | "delegated" | "all">("mine");
  const [spaceId, setSpaceId] = useState<string>("");
  const { data, isLoading } = useTasks(scope);
  const [staleOnly, setStaleOnly] = useState(false);
  const inSpace = (data ?? []).filter((t) => !spaceId || t.space_id === spaceId);
  const staleCount = inSpace.filter(isStale).length;
  const tasks = staleOnly ? inSpace.filter(isStale) : inSpace;
  const openId = params.get("open");
  const open = (id: string | null) => setParams(id ? { open: id } : {}, { replace: true });
  const openCount = tasks.filter((t) => !taskDone(t, app.me.id)).length;
  useEffect(() => { document.title = `Tasks · ${app.appName}`; return () => { document.title = app.appName; }; }, []);

  return (
    <>
      <Toolbar crumbs={<span className="crumb current">Tasks</span>} />
      <div className="scroll">
        <div className="column">
          <div className="view-head">
            <div className="grow">
              <h1 className="h-title">{scope === "mine" ? "My tasks" : scope === "delegated" ? "Assigned by me" : "All tasks"}</h1>
              <p className="h-sub">{isLoading ? " " : openCount ? `${openCount} open` : "Nothing open"}</p>
            </div>
          </div>
          <PhonePrompt />
          <div className="bar">
            <div className="segmented">
              <button className={scope === "mine" ? "on" : ""} onClick={() => setScope("mine")}>Mine</button>
              <button className={scope === "delegated" ? "on" : ""} onClick={() => setScope("delegated")}>Assigned by me</button>
              {app.me.role !== "guest" && <button className={scope === "all" ? "on" : ""} onClick={() => setScope("all")}>Everyone</button>}
            </div>
            <span className="grow" />
            {(staleOnly || staleCount > 0) && (
              <button className={`chip-btn${staleOnly ? " on" : ""}`} onClick={() => setStaleOnly((v) => !v)} title="Open tasks nobody has touched in two months, or more than a month overdue">
                {staleOnly ? "Showing stale" : `Stale (${staleCount})`}
              </button>
            )}
            {app.spaces.length > 0 && (
              <select className="field" style={{ width: "auto", height: 30, fontSize: 13 }} value={spaceId} onChange={(e) => setSpaceId(e.target.value)} aria-label="Filter by space">
                <option value="">All spaces</option>
                {app.spaces.map((s) => <option key={s.id} value={s.id}>{s.icon} {s.name}</option>)}
              </select>
            )}
          </div>
          {staleOnly && <p className="sec" style={{ margin: "4px 0 10px", fontSize: 13.5 }}>Open tasks nobody has touched in two months, or more than a month overdue. Tick off what's done, or open one to update it.</p>}
          {scope !== "delegated" && !staleOnly && <QuickAdd defaults={{ space_id: spaceId || null }} placeholder={spaceId ? `New task in ${app.spaceById.get(spaceId)?.name}` : "New task"} />}
          {isLoading ? <Spinner /> : tasks.length ? (
            <TaskGroups tasks={tasks} onOpen={open} showAssignee={scope !== "mine"} showSpace={!spaceId} />
          ) : (
            <Empty icon="✅" title={scope === "mine" ? "You're all caught up" : "No tasks here"}>
              {scope === "mine" ? "Tasks assigned to you, including actions from meetings, show up here." : "Tasks you hand to other people show up here."}
            </Empty>
          )}
        </div>
      </div>
      {openId && <TaskSheet id={openId} onClose={() => open(null)} />}
    </>
  );
}

type TaskFile = { id: string; name: string; size: number; created_by: string };
const fileSize = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** Documents attached to a task: add, download, remove. */
function TaskFiles({ taskId }: { taskId: string }) {
  const { data, refetch } = useQuery({ queryKey: ["task-files", taskId], queryFn: () => api<{ attachments: TaskFile[] }>(`/tasks/${taskId}/attachments`).then((r) => r.attachments) });
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const add = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    try {
      for (const f of Array.from(files)) {
        if (f.size > 20 * 1024 * 1024) { toast(`${f.name} is over 20 MB.`, { error: true }); continue; }
        await api(`/tasks/${taskId}/attachments`, { raw: f, headers: { "X-File-Name": encodeURIComponent(f.name) } });
      }
    } catch (e) { toastError(e); }
    setBusy(false);
    if (input.current) input.current.value = "";
    refetch();
  };
  const remove = async (f: TaskFile) => { try { await api(`/tasks/${taskId}/attachments/${f.id}`, { method: "DELETE" }); refetch(); } catch (e) { toastError(e); } };
  return (
    <>
      <div className="section-title" style={{ marginTop: 20, display: "flex", alignItems: "center" }}>
        <span style={{ flex: 1 }}>Documents</span>
        <button className="btn quiet" onClick={() => input.current?.click()} disabled={busy}><Paperclip />{busy ? "Adding…" : "Add a document"}</button>
        <input ref={input} type="file" multiple hidden onChange={(e) => add(e.target.files)} />
      </div>
      {data?.map((f) => (
        <div key={f.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 0" }}>
          <Paperclip style={{ width: 15, height: 15, flexShrink: 0 }} />
          <a href={`/api/tasks/${taskId}/attachments/${f.id}`} style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.name}</a>
          <span className="muted" style={{ fontSize: 12.5 }}>{fileSize(f.size)}</span>
          <button className="icon-btn" onClick={() => remove(f)} aria-label={`Remove ${f.name}`}><X /></button>
        </div>
      ))}
      {data && !data.length && <div className="muted" style={{ fontSize: 13 }}>No documents yet.</div>}
    </>
  );
}

export function TaskSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const app = useApp();
  // The task may be in any cached list; fall back to the full list.
  const cached = qc.getQueriesData<Task[]>({ queryKey: ["tasks"] }).flatMap(([, v]) => v ?? []).find((t) => t.id === id);
  const { data: all } = useTasks("all", !cached);
  const task = cached ?? all?.find((t) => t.id === id);
  const [title, setTitle] = useState<string | null>(null);
  const [notes, setNotes] = useState<string | null>(null);
  const [project, setProject] = useState<string | null>(null);

  if (!task) return <Sheet onClose={onClose}>{all ? <Empty icon="🫥" title="This task no longer exists" /> : <Spinner />}</Sheet>;
  const remove = async () => { try { await api(`/tasks/${id}`, { method: "DELETE" }); invalidate("tasks"); onClose(); } catch (e) { toastError(e); } };
  const commit = (field: "title" | "notes" | "project", v: string | null) => { if (v !== null && v !== task[field] && (field !== "title" || v.trim())) patchTask(id, { [field]: v }); };

  return (
    <Sheet onClose={onClose}>
      <div style={{ display: "flex", gap: 12, alignItems: "flex-start", paddingTop: 10 }}>
        <input type="checkbox" className="check" style={{ marginTop: 5 }} checked={taskDone(task, app.me.id)} onChange={(e) => patchTask(id, { status: e.target.checked ? "done" : "todo" })} aria-label="Done" />
        <AutoText className="page-title" value={title ?? task.title} onChange={setTitle} placeholder="Task name" onEnter={() => commit("title", title)} />
      </div>
      <div onBlur={() => { commit("title", title); commit("notes", notes); commit("project", project); }}>
        {task.needs_owner && task.status !== "done" && (
          <div className="banner warn" style={{ marginTop: 12 }}><AlertCircle />It wasn't clear in the meeting who should own this. Reassign it or keep it.<button className="btn" onClick={() => patchTask(id, { assignee_id: task.assignee_id })}>Keep</button></div>
        )}
        <div className="props" style={{ marginTop: 14, gridTemplateColumns: "110px minmax(0,1fr)" }}>
          <div className="k">Status</div>
          <div className="v" style={{ background: "none" }}>
            <div className="segmented">
              {(["todo", "doing", "done"] as const).map((s) => <button key={s} className={task.status === s ? "on" : ""} onClick={() => patchTask(id, { status: s })}>{s === "todo" ? "To do" : s === "doing" ? "In progress" : "Done"}</button>)}
            </div>
          </div>
          <div className="k">Owners</div>
          <div className="v" style={{ background: "none" }}><Owners task={task} onChange={(ids) => patchTask(id, { assignee_ids: ids })} /></div>
          <div className="k">Due</div>
          <div className="v"><input type="date" className="bare" value={task.due ?? ""} onChange={(e) => patchTask(id, { due: e.target.value || null })} /></div>
          {app.me.role !== "guest" && (<>
            <div className="k">Space</div>
            <div className="v" style={{ background: "none" }}><SpaceSelect value={task.space_id} onChange={(v) => patchTask(id, { space_id: v })} privateLabel="Private" /></div>
          </>)}
          <div className="k">Project</div>
          <div className="v"><input className="bare" placeholder="None" value={project ?? task.project} onChange={(e) => setProject(e.target.value)} /></div>
          {task.meeting_id && (<>
            <div className="k">From</div>
            <div className="v"><Link to={`/meetings/${task.meeting_id}`} className="chip blue" onClick={onClose}><Mic />{task.meeting_title || "Meeting"}</Link></div>
          </>)}
          {task.asset_id && (<>
            <div className="k">Asset</div>
            <div className="v"><Link to={`/maintenance/${task.asset_id}`} className="chip blue" onClick={onClose}><Wrench />{task.asset_name || "Asset"}</Link></div>
          </>)}
        </div>
        <textarea className="field" placeholder="Notes" value={notes ?? task.notes} onChange={(e) => setNotes(e.target.value)} rows={3} />
      </div>
      <TaskFiles taskId={id} />
      <div className="section-title" style={{ marginTop: 20 }}>Comments</div>
      <CommentThread kind="task" id={id} compact />
      <div style={{ display: "flex", alignItems: "center", margin: "18px 0 14px" }}>
        <span className="muted" style={{ fontSize: 12.5, flex: 1 }}>Created by {app.userById.get(task.creator_id)?.name ?? "someone"} · {new Date(task.created_at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}</span>
        <button className="btn quiet danger" onClick={remove}><Trash2 />Delete</button>
        <button className="btn primary" style={{ marginLeft: 8 }} onClick={onClose}>Done</button>
      </div>
    </Sheet>
  );
}
