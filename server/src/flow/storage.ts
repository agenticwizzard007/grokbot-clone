import { db } from '../db.js';
export const hasTable = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
// All callers use static SQL. Optional tables belong to runtime modules loaded at app startup.
export const rows = (table: string, sql: string, ...args: (string | number)[]): any[] => hasTable(table) ? db.prepare(sql).all(...args) : [];
export const one = (table: string, sql: string, ...args: (string | number)[]): any => rows(table, sql, ...args)[0];
