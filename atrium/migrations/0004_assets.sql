-- Maintenance: equipment and other assets, their upkeep schedules, a service log, and
-- documents (manuals, invoices, photos). Each asset belongs to one business (space).

CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  make TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  serial TEXT NOT NULL DEFAULT '',
  supplier TEXT NOT NULL DEFAULT '',
  supplier_contact TEXT NOT NULL DEFAULT '',
  purchased_on TEXT,
  warranty_until TEXT,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','out_of_service','retired')),
  photo_file_id TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX assets_space ON assets(space_id, status);

-- A recurring job on an asset. Each time it falls due, one task is created and assigned
-- either to a named person, or to whoever Deputy has on shift in an area that day.
CREATE TABLE asset_schedules (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  every_n INTEGER NOT NULL DEFAULT 1,
  every_unit TEXT NOT NULL DEFAULT 'month' CHECK (every_unit IN ('day','week','month','year')),
  assign_mode TEXT NOT NULL DEFAULT 'person' CHECK (assign_mode IN ('person','shift')),
  assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  deputy_area_id TEXT,
  deputy_area_name TEXT NOT NULL DEFAULT '',
  shift_pick TEXT NOT NULL DEFAULT 'last' CHECK (shift_pick IN ('first','last')),
  fallback_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  lead_days INTEGER NOT NULL DEFAULT 0,
  next_due TEXT NOT NULL,
  last_done TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  current_task_id TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX asset_schedules_due ON asset_schedules(active, next_due);
CREATE INDEX asset_schedules_asset ON asset_schedules(asset_id);

-- What happened to an asset: scheduled jobs completed or skipped, repairs, breakdowns, notes.
CREATE TABLE asset_log (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  schedule_id TEXT REFERENCES asset_schedules(id) ON DELETE SET NULL,
  task_id TEXT,
  kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('done','skipped','service','repair','fault','note')),
  happened_on TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  cost_pence INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX asset_log_asset ON asset_log(asset_id, happened_on);

-- Manuals, invoices, photos, certificates. The bytes live in R2 under assets/<id>.
CREATE TABLE asset_files (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  log_id TEXT REFERENCES asset_log(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('photo','manual','invoice','certificate','other')),
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  uploaded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX asset_files_asset ON asset_files(asset_id, created_at);

ALTER TABLE tasks ADD COLUMN asset_id TEXT;
ALTER TABLE tasks ADD COLUMN schedule_id TEXT;
