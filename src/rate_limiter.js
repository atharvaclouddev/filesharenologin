import { DurableObject } from "cloudflare:workers";
import { generateTokenHex, jsonResponse } from "./utils.js";

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 15;

export class RateLimiter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  ensureSchema() {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS attempts (
        ip TEXT PRIMARY KEY,
        timestamps_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sys_config (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
  }

  async fetch(request) {
    this.ensureSchema();
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/secret") {
      const row = this.ctx.storage.sql
        .exec("SELECT v FROM sys_config WHERE k = 'cookie_secret'")
        .toArray()[0];
      if (row) {
        return jsonResponse({ secret: row.v });
      }
      const generated = generateTokenHex(32);
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO sys_config (k, v) VALUES ('cookie_secret', ?)",
        generated
      );
      return jsonResponse({ secret: generated });
    }

    if (request.method === "GET" && path === "/kv") {
      const key = url.searchParams.get("k") || "";
      if (!key) return jsonResponse({ value: null });
      const row = this.ctx.storage.sql
        .exec("SELECT v FROM sys_config WHERE k = ?", key)
        .toArray()[0];
      return jsonResponse({ value: row ? row.v : null });
    }

    if (request.method === "POST" && path === "/kv") {
      const { k, v } = await request.json();
      if (!k) return jsonResponse({ error: "Missing key" }, 400);
      if (v === null || v === "") {
        this.ctx.storage.sql.exec("DELETE FROM sys_config WHERE k = ?", k);
      } else {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO sys_config (k, v) VALUES (?, ?)",
          k,
          String(v)
        );
      }
      return jsonResponse({ ok: true });
    }

    if (request.method === "POST" && path === "/check") {
      const { ip } = await request.json();
      const now = Date.now();
      const recent = this.getRecentAttempts(ip, now);
      return jsonResponse({ limited: recent.length >= MAX_ATTEMPTS, count: recent.length });
    }

    if (request.method === "POST" && path === "/fail") {
      const { ip } = await request.json();
      const now = Date.now();
      const recent = this.getRecentAttempts(ip, now);
      recent.push(now);
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO attempts (ip, timestamps_json) VALUES (?, ?)",
        ip,
        JSON.stringify(recent)
      );
      return jsonResponse({ limited: recent.length >= MAX_ATTEMPTS, count: recent.length });
    }

    if (request.method === "POST" && path === "/clear") {
      const { ip } = await request.json();
      this.ctx.storage.sql.exec("DELETE FROM attempts WHERE ip = ?", ip);
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: "Not found" }, 404);
  }

  getRecentAttempts(ip, now) {
    const row = this.ctx.storage.sql
      .exec("SELECT timestamps_json FROM attempts WHERE ip = ?", ip)
      .toArray()[0];
    if (!row) return [];
    let list = [];
    try {
      list = JSON.parse(row.timestamps_json);
    } catch {
      list = [];
    }
    const filtered = list.filter((t) => now - t < WINDOW_MS);
    if (filtered.length !== list.length) {
      if (filtered.length === 0) {
        this.ctx.storage.sql.exec("DELETE FROM attempts WHERE ip = ?", ip);
      } else {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO attempts (ip, timestamps_json) VALUES (?, ?)",
          ip,
          JSON.stringify(filtered)
        );
      }
    }
    return filtered;
  }
}
