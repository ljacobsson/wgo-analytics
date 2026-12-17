import type { Dataset, DatasetColumn } from '../../contract';
import { query } from '../db';

/** A datasets row (lib/schema.ts): the table's name, key fields and discovered columns. */
export interface DatasetRow {
  project_id: string;
  id: string;
  name: string;
  description: string | null;
  key_fields: string[];
  columns: DatasetColumn[];
  schema_version: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export const toDataset = (r: DatasetRow): Dataset => ({
  id: r.id, name: r.name, description: r.description, keyFields: r.key_fields ?? [], columns: r.columns ?? [],
  createdBy: r.created_by, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});

/** A project's datasets by name. Read fresh every time: the SQL editor must see a column the moment it's discovered. */
export const datasetRows = (pid: string) => query<DatasetRow>('SELECT * FROM datasets WHERE project_id = $1 ORDER BY name', [pid]);

export async function datasetByName(pid: string, name: string): Promise<DatasetRow | null> {
  const [r] = await query<DatasetRow>('SELECT * FROM datasets WHERE project_id = $1 AND name = $2', [pid, name]);
  return r ?? null;
}

export async function datasetById(pid: string, id: string): Promise<DatasetRow | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const [r] = await query<DatasetRow>('SELECT * FROM datasets WHERE project_id = $1 AND id = $2', [pid, id]);
  return r ?? null;
}
