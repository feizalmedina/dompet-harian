import fs from "fs";
import path from "path";
import express from 'express';
import crypto from 'node:crypto';
import { initDb, query, getOne, withTx } from "./db.js";

const nowWIB = () => new Date(Date.now() + 7 * 3600e3).toISOString();
const todayWIB = () => nowWIB().slice(0, 10);

const TOKEN_SECRET = process.env.TOKEN_SECRET || "dompet-harian-secret-key-2026";
const hashPass = (pw) => crypto.createHash("sha256").update(pw).digest("hex");

function signToken(userId, username) {
  const payload = Buffer.from(JSON.stringify({ uid: userId, u: username, exp: Date.now() + 7 * 86400e3 })).toString("base64url");
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expected = crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest("base64url");
  if (sig !== expected) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.uid || data.exp < Date.now()) return null;
    return data.uid;
  } catch {
    return null;
  }
}

export function createApp() {
  const app = express();
  let dbReady = null;
  app.use(async (req, res, next) => {
    try {
      if (!dbReady) {
        dbReady = initDb().catch((e) => { dbReady = null; throw e; });
      }
      await dbReady;
      next();
    } catch (err) {
      res.status(500).json({ error: "DB_ERROR", detail: err.message });
    }
  });
  app.use(express.json());

  const auth = (req, res, next) => {
    const token = (req.headers.authorization || "").replace("Bearer ", "");
    const userId = verifyToken(token);
    if (!userId) return res.status(401).json({ error: "Sesi habis, silakan login ulang" });
    req.userId = userId;
    next();
  };

  // Register + Auto-seed 3 Dompet Bawaan
  app.post('/api/register', async (req, res) => {
    const { username, password } = req.body || {};
    const cleanUser = String(username || "").trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,24}$/.test(cleanUser)) {
      return res.status(400).json({ error: "Username 3-24 karakter (huruf, angka, titik, atau _ tanpa spasi)" });
    }
    if (!password || String(password).length < 4) {
      return res.status(400).json({ error: "Password minimal 4 karakter" });
    }
    try {
      const userId = await withTx(async (tx) => {
        const rows = await tx(
          'INSERT INTO users (username, pass_hash) VALUES (?, ?) RETURNING id',
          [cleanUser, hashPass(password)]
        );
        const uid = Number(rows[0].id);
        await tx(
          "INSERT INTO wallets (user_id, name, balance) VALUES (?, ?, 0), (?, ?, 0), (?, ?, 0)",
          [uid, "Tunai", uid, "QRIS / E-Wallet", uid, "Rekening Bank"]
        );
        return uid;
      });
      const token = signToken(userId, cleanUser);
      res.status(201).json({ token, username: cleanUser });
    } catch (err) {
      res.status(409).json({ error: 'Username sudah dipakai' });
    }
  });

  // Login (termasuk akun demo otomatis jika belum ada)
  app.post('/api/login', async (req, res) => {
    const cleanUser = String(req.body?.username || '').trim().toLowerCase();
    const pass = String(req.body?.password || '');

    // Auto-seed akun demo khusus untuk rekruter portofolio
    if (cleanUser === 'demo' && pass === 'demo123') {
      let demoUser = await getOne('SELECT * FROM users WHERE username = ?', ['demo']);
      if (!demoUser) {
        const uid = await withTx(async (tx) => {
          const rows = await tx(
            'INSERT INTO users (username, pass_hash, daily_budget) VALUES (?, ?, 100000) RETURNING id',
            ['demo', hashPass('demo123')]
          );
          const id = Number(rows[0].id);
          const w1 = await tx('INSERT INTO wallets (user_id, name, balance) VALUES (?, ?, 350000) RETURNING id', [id, 'Tunai']);
          const w2 = await tx('INSERT INTO wallets (user_id, name, balance) VALUES (?, ?, 825000) RETURNING id', [id, 'QRIS / E-Wallet']);
          await tx('INSERT INTO wallets (user_id, name, balance) VALUES (?, ?, 2500000) RETURNING id', [id, 'Rekening Bank']);
          const t = todayWIB();
          await tx(
            'INSERT INTO transactions (user_id, wallet_id, type, category, amount, note, date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [id, Number(w2[0].id), 'expense', 'Makan & Minum', 28000, 'Ayam geprek + es teh', t, nowWIB()]
          );
          await tx(
            'INSERT INTO transactions (user_id, wallet_id, type, category, amount, note, date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [id, Number(w1[0].id), 'expense', 'Transportasi / Bensin', 20000, 'Pertalite motor', t, nowWIB()]
          );
          return id;
        });
        demoUser = { id: uid, username: 'demo' };
      }
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(token, Number(demoUser.id));
      return res.json({ token, username: 'demo' });
    }

    const user = await getOne('SELECT * FROM users WHERE username = ?', [cleanUser]);
    if (!user || user.pass_hash !== hashPass(pass)) {
      return res.status(401).json({ error: 'Username atau password salah' });
    }
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, Number(user.id));
    res.json({ token, username: user.username });
  });

  // Dashboard Summary
  app.get('/api/dashboard', auth, async (req, res) => {
    const date = req.query.date || todayWIB();
    const monthPrefix = date.slice(0, 7);

    const user = await getOne('SELECT username, daily_budget FROM users WHERE id = ?', [req.userId]);
    const wallets = await query('SELECT id, name, balance FROM wallets WHERE user_id = ? ORDER BY id ASC', [req.userId]);
    const totalBalance = wallets.reduce((acc, w) => acc + Number(w.balance), 0);

    const expRow = await getOne(
      "SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE user_id = ? AND date = ? AND type = 'expense'",
      [req.userId, date]
    );
    const monthStats = await getOne(`
      SELECT
        COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income,
        COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense
      FROM transactions WHERE user_id = ? AND date LIKE ?
    `, [req.userId, `${monthPrefix}%`]);

    const transactions = await query(`
      SELECT t.*, w.name AS wallet_name
      FROM transactions t
      JOIN wallets w ON t.wallet_id = w.id
      WHERE t.user_id = ? AND t.date = ?
      ORDER BY t.id DESC
    `, [req.userId, date]);

    res.json({
      today: todayWIB(),
      date,
      username: user.username,
      dailyBudget: Number(user.daily_budget),
      todayExpense: Number(expRow.total),
      totalBalance,
      wallets: wallets.map(w => ({ ...w, id: Number(w.id), balance: Number(w.balance) })),
      monthIncome: Number(monthStats.income),
      monthExpense: Number(monthStats.expense),
      transactions: transactions.map(t => ({ ...t, id: Number(t.id), amount: Number(t.amount) }))
    });
  });

  // Update Target Budget Harian
  app.patch('/api/budget', auth, async (req, res) => {
    const budget = Number(req.body?.dailyBudget);
    if (!Number.isInteger(budget) || budget < 0) return res.status(400).json({ error: 'Nominal budget tidak valid' });
    await query('UPDATE users SET daily_budget = ? WHERE id = ?', [budget, req.userId]);
    res.json({ ok: true });
  });

  // Catat Transaksi Baru (Atomic Database Transaction)
  app.post('/api/transactions', auth, async (req, res) => {
    const { walletId, type, category, amount, note, date } = req.body || {};
    const numAmount = Number(amount);
    if (!['expense', 'income'].includes(type) || !Number.isInteger(numAmount) || numAmount <= 0 || !category) {
      return res.status(400).json({ error: 'Isi kategori dan nominal Rupiah dengan benar' });
    }
    const wallet = await getOne('SELECT * FROM wallets WHERE id = ? AND user_id = ?', [Number(walletId), req.userId]);
    if (!wallet) return res.status(400).json({ error: 'Dompet tidak ditemukan' });

    const txDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : todayWIB();
    const delta = type === 'income' ? numAmount : -numAmount;

    try {
      await withTx(async (tx) => {
        await tx(
          'INSERT INTO transactions (user_id, wallet_id, type, category, amount, note, date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [req.userId, Number(wallet.id), type, String(category), numAmount, String(note || '').trim(), txDate, nowWIB()]
        );
        await tx('UPDATE wallets SET balance = balance + ? WHERE id = ?', [delta, Number(wallet.id)]);
      });
      res.status(201).json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: 'Gagal menyimpan transaksi' });
    }
  });

  // Hapus Transaksi & Pulihkan Saldo Dompet
  app.delete('/api/transactions/:id', auth, async (req, res) => {
    const txRow = await getOne('SELECT * FROM transactions WHERE id = ? AND user_id = ?', [Number(req.params.id), req.userId]);
    if (!txRow) return res.status(404).json({ error: 'Transaksi tidak ditemukan' });

    const revertDelta = txRow.type === 'income' ? -Number(txRow.amount) : Number(txRow.amount);
    try {
      await withTx(async (tx) => {
        await tx('DELETE FROM transactions WHERE id = ?', [Number(txRow.id)]);
        await tx('UPDATE wallets SET balance = balance + ? WHERE id = ?', [revertDelta, Number(txRow.wallet_id)]);
      });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: 'Gagal menghapus transaksi' });
    }
  });

  // Export CSV Bulanan
  app.get('/api/export', auth, async (req, res) => {
    const month = String(req.query.month || todayWIB().slice(0, 7));
    const rows = await query(`
      SELECT t.date, t.type, t.category, w.name AS wallet, t.amount, t.note
      FROM transactions t JOIN wallets w ON t.wallet_id = w.id
      WHERE t.user_id = ? AND t.date LIKE ? ORDER BY t.date ASC, t.id ASC
    `, [req.userId, `${month}%`]);

    const header = 'Tanggal,Tipe,Kategori,Dompet,Nominal,Catatan\n';
    const csv = header + rows.map(r =>
      `${r.date},${r.type === 'income' ? 'Pemasukan' : 'Pengeluaran'},"${r.category}","${r.wallet}",${r.amount},"${String(r.note || '').replace(/"/g, '""')}"`
    ).join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="laporan-keuangan-${month}.csv"`);
    res.send(csv);
  });

  const indexHtml = fs.readFileSync(new URL("./public/index.html", import.meta.url), "utf8");
  app.get("/", (req, res) => res.type("html").send(indexHtml));
  return app;
}


let initPromise = null;
const app = createApp();

export default app;
