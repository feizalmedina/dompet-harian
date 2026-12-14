import pg from 'pg';
import { DatabaseSync } from 'node:sqlite';

const isPg = Boolean(process.env.DATABASE_URL);
let pool = null;
let sqlite = null;

if (isPg) {
  pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
} else {
  sqlite = new DatabaseSync('finance.db');
}

// Helper universal agar query berjalan identik di PostgreSQL & SQLite
function toPgParams(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

export async function query(sql, params = []) {
  if (isPg) {
    const res = await pool.query(toPgParams(sql), params);
    return res.rows;
  }
  const trimmed = sql.trim().toUpperCase();
  if (trimmed.startsWith('SELECT') || trimmed.includes('RETURNING')) {
    return sqlite.prepare(sql).all(...params);
  }
  sqlite.prepare(sql).run(...params);
  return [];
}

export async function getOne(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

export async function withTx(fn) {
  if (isPg) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const txQuery = async (sql, params = []) => {
        const res = await client.query(toPgParams(sql), params);
        return res.rows;
      };
      const result = await fn(txQuery);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } else {
    sqlite.exec('BEGIN');
    try {
      const txQuery = async (sql, params = []) => {
        const trimmed = sql.trim().toUpperCase();
        if (trimmed.startsWith('SELECT') || trimmed.includes('RETURNING')) {
          return sqlite.prepare(sql).all(...params);
        }
        sqlite.prepare(sql).run(...params);
        return [];
      };
      const result = await fn(txQuery);
      sqlite.exec('COMMIT');
      return result;
    } catch (err) {
      sqlite.exec('ROLLBACK');
      throw err;
    }
  }
}

export async function initDb() {
  try {
    await query("SELECT 1 FROM transactions LIMIT 1");
    return;
  } catch {}
  const idType = isPg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id ${idType},
      username TEXT UNIQUE NOT NULL,
      pass_hash TEXT NOT NULL,
      daily_budget INTEGER DEFAULT 75000
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS wallets (
      id ${idType},
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      balance INTEGER DEFAULT 0
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id ${idType},
      user_id INTEGER NOT NULL,
      wallet_id INTEGER NOT NULL,
      type TEXT CHECK(type IN ('expense', 'income')) NOT NULL,
      category TEXT NOT NULL,
      amount INTEGER NOT NULL,
      note TEXT DEFAULT '',
      date TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  console.log(`Database siap (${isPg ? 'PostgreSQL Cloud' : 'SQLite Lokal'})`);
}
