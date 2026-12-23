import * as SQLite from 'expo-sqlite';

// Offline-first (F0): apenas abertura do banco local.
export function openDatabase(): Promise<SQLite.SQLiteDatabase> {
  return SQLite.openDatabaseAsync('erp.db');
}
