import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { catalogueConflictError, catalogueNotFoundError, invalidCatalogueError } from './errors.js';

export interface Template {
  id: number;
  name: string;
  role: string;
  model: string;
  guidance: string;
  settings: Record<string, unknown>;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export interface Assignment {
  id: number;
  templateId: number;
  projectId: number;
  guidanceOverride: string | null;
  enabled: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export interface EffectiveSettings {
  templateId: number;
  projectId: number;
  assigned: boolean;
  enabled: boolean;
  guidance: string;
  settings: Record<string, unknown>;
}
interface TRow {
  id: number;
  name: string;
  role: string;
  model: string;
  guidance: string;
  settings_json: string;
  revision: number;
  created_at: string;
  updated_at: string;
}
interface ARow {
  id: number;
  template_id: number;
  project_id: number;
  guidance_override: string | null;
  enabled: number;
  revision: number;
  created_at: string;
  updated_at: string;
}
const iso = (now?: () => Date): string => (now?.() ?? new Date()).toISOString();
const toT = (r: TRow): Template => ({
  id: r.id,
  name: r.name,
  role: r.role,
  model: r.model,
  guidance: r.guidance,
  settings: JSON.parse(r.settings_json) as Record<string, unknown>,
  revision: r.revision,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toA = (r: ARow): Assignment => ({
  id: r.id,
  templateId: r.template_id,
  projectId: r.project_id,
  guidanceOverride: r.guidance_override,
  enabled: r.enabled === 1,
  revision: r.revision,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const reqStr = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !v.trim()) {
    throw invalidCatalogueError(`${field} is required.`);
  }
  return v.trim();
};
const optStr = (v: unknown, field: string): string =>
  v === undefined || v === null
    ? ''
    : typeof v === 'string'
      ? v
      : ((): never => {
          throw invalidCatalogueError(`${field} must be a string.`);
        })();
const parseSettings = (v: unknown): Record<string, unknown> => {
  if (v === undefined || v === null) {
    return {};
  }
  if (typeof v !== 'object' || Array.isArray(v)) {
    throw invalidCatalogueError('settings must be an object.');
  }
  return v as Record<string, unknown>;
};
const parseRev = (v: unknown): number => {
  if (!Number.isSafeInteger(v) || (v as number) <= 0) {
    throw invalidCatalogueError('expectedRevision is required.');
  }
  return v as number;
};
const parseId = (v: unknown, field: string): number => {
  if (!Number.isSafeInteger(v) || (v as number) <= 0) {
    throw invalidCatalogueError(`${field} is required.`);
  }
  return v as number;
};
const requireConfirm = (v: unknown): void => {
  if (v !== true) {
    throw invalidCatalogueError('Confirmation is required.');
  }
};
const getTemplate = (db: AppDatabase, id: number): TRow => {
  const r = db.statement<TRow>('SELECT * FROM agent_templates WHERE id = ?').get(id);
  if (!r) {
    throw catalogueNotFoundError();
  }
  return r;
};
const getAssignment = (db: AppDatabase, id: number): ARow => {
  const r = db.statement<ARow>('SELECT * FROM agent_assignments WHERE id = ?').get(id);
  if (!r) {
    throw catalogueNotFoundError();
  }
  return r;
};
const checkRev = (actual: number, expected: number): void => {
  if (actual !== expected) {
    throw catalogueConflictError(`Stale revision: expected ${expected}, current is ${actual}.`);
  }
};

export function listTemplates(db: AppDatabase): Template[] {
  return db
    .statement<TRow>('SELECT * FROM agent_templates ORDER BY name COLLATE NOCASE, id')
    .all()
    .map(toT);
}
export function getTemplateById(db: AppDatabase, id: number): Template {
  return toT(getTemplate(db, id));
}
export function createTemplate(
  db: AppDatabase,
  input: Record<string, unknown>,
  deps: { now?: () => Date } = {},
): Template {
  const name = reqStr(input.name, 'name');
  const role = reqStr(input.role, 'role');
  return withWriteTransaction(db, () => {
    if (db.statement('SELECT 1 FROM agent_templates WHERE name = ? COLLATE NOCASE').get(name)) {
      throw catalogueConflictError(`A template named "${name}" already exists.`);
    }
    const ts = iso(deps.now);
    const info = db
      .statement(
        'INSERT INTO agent_templates (name,role,model,guidance,settings_json,revision,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?)',
      )
      .run(
        name,
        role,
        optStr(input.model, 'model'),
        optStr(input.guidance, 'guidance'),
        JSON.stringify(parseSettings(input.settings)),
        ts,
        ts,
      );
    return toT(getTemplate(db, Number(info.lastInsertRowid)));
  });
}
export function updateTemplate(
  db: AppDatabase,
  id: number,
  input: Record<string, unknown>,
  deps: { now?: () => Date } = {},
): Template {
  const expected = parseRev(input.expectedRevision);
  const name = reqStr(input.name, 'name');
  const role = reqStr(input.role, 'role');
  return withWriteTransaction(db, () => {
    const cur = getTemplate(db, id);
    checkRev(cur.revision, expected);
    const dup = db
      .statement<{ id: number }>('SELECT id FROM agent_templates WHERE name = ? COLLATE NOCASE')
      .get(name);
    if (dup && dup.id !== id) {
      throw catalogueConflictError(`A template named "${name}" already exists.`);
    }
    db.statement(
      'UPDATE agent_templates SET name=?,role=?,model=?,guidance=?,settings_json=?,revision=revision+1,updated_at=? WHERE id=?',
    ).run(
      name,
      role,
      optStr(input.model, 'model'),
      optStr(input.guidance, 'guidance'),
      JSON.stringify(parseSettings(input.settings)),
      iso(deps.now),
      id,
    );
    return toT(getTemplate(db, id));
  });
}
export function removeTemplate(db: AppDatabase, id: number, input: Record<string, unknown>): void {
  const expected = parseRev(input.expectedRevision);
  requireConfirm(input.confirm);
  return withWriteTransaction(db, () => {
    checkRev(getTemplate(db, id).revision, expected);
    const count =
      db
        .statement<{ c: number }>(
          'SELECT COUNT(*) AS c FROM agent_assignments WHERE template_id = ?',
        )
        .get(id)?.c ?? 0;
    if (count > 0 && input.cascade !== true) {
      throw catalogueConflictError('Template has project assignments. Confirm cascade removal.');
    }
    db.statement('DELETE FROM agent_assignments WHERE template_id = ?').run(id);
    db.statement('DELETE FROM agent_templates WHERE id = ?').run(id);
  });
}
export function listAssignments(db: AppDatabase): Assignment[] {
  return db.statement<ARow>('SELECT * FROM agent_assignments ORDER BY id').all().map(toA);
}
export function createAssignment(
  db: AppDatabase,
  input: Record<string, unknown>,
  deps: { now?: () => Date } = {},
): Assignment {
  const templateId = parseId(input.templateId, 'templateId');
  const projectId = parseId(input.projectId, 'projectId');
  return withWriteTransaction(db, () => {
    getTemplate(db, templateId);
    if (!db.statement('SELECT 1 FROM projects WHERE id = ?').get(projectId)) {
      throw catalogueNotFoundError();
    }
    if (
      db
        .statement('SELECT 1 FROM agent_assignments WHERE template_id = ? AND project_id = ?')
        .get(templateId, projectId)
    ) {
      throw catalogueConflictError('Template is already assigned to this project.');
    }
    const ts = iso(deps.now);
    const info = db
      .statement(
        'INSERT INTO agent_assignments (template_id,project_id,guidance_override,enabled,revision,created_at,updated_at) VALUES (?,?,?,1,1,?,?)',
      )
      .run(
        templateId,
        projectId,
        input.guidanceOverride === undefined || input.guidanceOverride === null
          ? null
          : optStr(input.guidanceOverride, 'guidanceOverride') || null,
        ts,
        ts,
      );
    return toA(getAssignment(db, Number(info.lastInsertRowid)));
  });
}
export function transferAssignment(
  db: AppDatabase,
  id: number,
  input: Record<string, unknown>,
  deps: { now?: () => Date } = {},
): Assignment {
  const toProjectId = parseId(input.toProjectId, 'toProjectId');
  const expected = parseRev(input.expectedRevision);
  requireConfirm(input.confirm);
  return withWriteTransaction(db, () => {
    const cur = getAssignment(db, id);
    checkRev(cur.revision, expected);
    if (!db.statement('SELECT 1 FROM projects WHERE id = ?').get(toProjectId)) {
      throw catalogueNotFoundError();
    }
    if (cur.project_id === toProjectId) {
      throw catalogueConflictError('Assignment is already in the target project.');
    }
    if (
      db
        .statement(
          'SELECT 1 FROM agent_assignments WHERE template_id = ? AND project_id = ? AND id <> ?',
        )
        .get(cur.template_id, toProjectId, id)
    ) {
      throw catalogueConflictError('Template is already assigned to the target project.');
    }
    db.statement(
      'UPDATE agent_assignments SET project_id=?,revision=revision+1,updated_at=? WHERE id=?',
    ).run(toProjectId, iso(deps.now), id);
    return toA(getAssignment(db, id));
  });
}
export function removeAssignment(
  db: AppDatabase,
  id: number,
  input: Record<string, unknown>,
): void {
  const expected = parseRev(input.expectedRevision);
  requireConfirm(input.confirm);
  return withWriteTransaction(db, () => {
    checkRev(getAssignment(db, id).revision, expected);
    db.statement('DELETE FROM agent_assignments WHERE id = ?').run(id);
  });
}
export function effectiveSettings(
  db: AppDatabase,
  templateId: number,
  projectId: number,
): EffectiveSettings {
  const t = getTemplate(db, templateId);
  const a = db
    .statement<ARow>('SELECT * FROM agent_assignments WHERE template_id = ? AND project_id = ?')
    .get(templateId, projectId);
  return {
    templateId,
    projectId,
    assigned: !!a,
    enabled: a ? a.enabled === 1 : false,
    guidance: a?.guidance_override ?? t.guidance,
    settings: JSON.parse(t.settings_json) as Record<string, unknown>,
  };
}
