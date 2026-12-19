'use strict';
// Users, passwords and login sessions.
//
// createAuth(cryptoFns) builds the functions around a small set of crypto
// helpers, so the same rules run on the server (src/crypto-node.js) and in the
// browser demo (demo/crypto-browser.js). The helpers are async; every hash is
// worked out before a database transaction starts, because transactions must
// run without awaiting.

const { transaction } = require('./schema');
const { AppError, text, id, bool } = require('./store');

const SESSION_DAYS = 30;

function validPassword(password) {
  if (typeof password !== 'string' || password.length < 6) {
    throw new AppError(400, 'Password must be at least 6 characters');
  }
  if (password.length > 200) throw new AppError(400, 'Password is too long');
  return password;
}

function validUsername(username) {
  const u = text(username, 'Username', { max: 40, required: true }).toLowerCase();
  if (!/^[a-z0-9._-]+$/.test(u)) {
    throw new AppError(400, 'Username can only use letters, numbers, dot, dash and underscore (no spaces)');
  }
  return u;
}

function validRole(role) {
  if (role !== 'admin' && role !== 'staff') throw new AppError(400, 'Role must be admin or staff');
  return role;
}

const PUBLIC_USER = 'id, username, display_name, role, active, created_at';

function shapeUser(u) {
  return u && { id: u.id, username: u.username, display_name: u.display_name, role: u.role, active: u.active === 1, created_at: u.created_at };
}

function createAuth({ hashPassword, verifyPassword, randomToken, tokenHash }) {
  // Used so a login for an unknown username takes as long as a real one.
  let dummyHash = null;
  const getDummyHash = async () => (dummyHash = dummyHash || await hashPassword('not-a-real-password'));

  function userCount(db) {
    return db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  }

  // First run: create the first admin. Only works while there are no users.
  async function setupFirstAdmin(db, input) {
    const username = validUsername(input.username);
    const displayName = text(input.display_name, 'Name', { max: 80, required: true });
    const hash = await hashPassword(validPassword(input.password));
    return transaction(db, () => {
      if (userCount(db) > 0) throw new AppError(409, 'Setup is already done. Please log in.');
      const r = db.prepare(`INSERT INTO users (username, display_name, password_hash, role)
        VALUES (?, ?, ?, 'admin')`).run(username, displayName, hash);
      return shapeUser(db.prepare(`SELECT ${PUBLIC_USER} FROM users WHERE id = ?`).get(Number(r.lastInsertRowid)));
    });
  }

  function listUsers(db) {
    return db.prepare(`SELECT ${PUBLIC_USER} FROM users ORDER BY active DESC, display_name COLLATE NOCASE`).all().map(shapeUser);
  }

  async function createUser(db, input) {
    const username = validUsername(input.username);
    const displayName = text(input.display_name, 'Name', { max: 80, required: true });
    const role = validRole(input.role);
    const hash = await hashPassword(validPassword(input.password));
    try {
      const r = db.prepare('INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)')
        .run(username, displayName, hash, role);
      return shapeUser(db.prepare(`SELECT ${PUBLIC_USER} FROM users WHERE id = ?`).get(Number(r.lastInsertRowid)));
    } catch (err) {
      if (/UNIQUE constraint failed/.test(err.message)) throw new AppError(409, `Username "${username}" is already taken`);
      throw err;
    }
  }

  async function updateUser(db, userId, input, actingUser) {
    const uid = id(userId, 'User');
    const newHash = input.password === undefined ? null : await hashPassword(validPassword(input.password));
    return transaction(db, () => {
      const current = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
      if (!current) throw new AppError(404, 'User not found');
      const role = input.role === undefined ? current.role : validRole(input.role);
      const active = input.active === undefined ? current.active === 1 : bool(input.active, 'Active');
      const displayName = input.display_name === undefined ? current.display_name
        : text(input.display_name, 'Name', { max: 80, required: true });
      if (uid === actingUser.id && (role !== 'admin' || !active)) {
        throw new AppError(400, 'You cannot remove your own admin access or deactivate yourself');
      }
      if (current.role === 'admin' && current.active === 1 && (role !== 'admin' || !active)) {
        const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n;
        if (admins <= 1) throw new AppError(400, 'There must always be at least one active admin');
      }
      db.prepare('UPDATE users SET role = ?, active = ?, display_name = ? WHERE id = ?')
        .run(role, active ? 1 : 0, displayName, uid);
      if (newHash) db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(newHash, uid);
      // Any change to access or password signs the person out everywhere.
      if (!active || role !== current.role || newHash) {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid);
      }
      return shapeUser(db.prepare(`SELECT ${PUBLIC_USER} FROM users WHERE id = ?`).get(uid));
    });
  }

  async function changeOwnPassword(db, user, input, currentToken) {
    if (typeof input.current_password !== 'string') throw new AppError(400, 'Enter your current password');
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id);
    if (!(await verifyPassword(input.current_password, row.password_hash))) throw new AppError(400, 'Current password is wrong');
    const hash = await hashPassword(validPassword(input.new_password));
    const keep = await tokenHash(currentToken);
    transaction(db, () => {
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
      // Sign out other devices, keep this one.
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(user.id, keep);
    });
  }

  async function login(db, username, password) {
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      throw new AppError(400, 'Enter your username and password');
    }
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim().toLowerCase());
    const ok = (await verifyPassword(password, row ? row.password_hash : await getDummyHash())) && row;
    if (!ok) throw new AppError(401, 'Wrong username or password');
    if (row.active !== 1) throw new AppError(403, 'This account has been switched off. Ask an admin.');
    const token = randomToken();
    const expires = Date.now() + SESSION_DAYS * 24 * 3600 * 1000;
    const hashed = await tokenHash(token);
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hashed, row.id, expires);
    return { token, user: shapeUser(row), maxAgeSeconds: SESSION_DAYS * 24 * 3600 };
  }

  async function userForToken(db, token) {
    if (!token) return null;
    const row = db.prepare(`SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`).get(await tokenHash(token));
    if (!row || row.expires_at < Date.now() || row.active !== 1) return null;
    return shapeUser(row);
  }

  async function logout(db, token) {
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(await tokenHash(token));
  }

  return {
    userCount, setupFirstAdmin, listUsers, createUser, updateUser, changeOwnPassword, login, userForToken, logout,
  };
}

module.exports = { createAuth };
