const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      const url = new URL(request.url);
      const action = url.searchParams.get("action");

      function generateRandomUsername() {
        const adjs = [
          "Quantum",
          "Silent",
          "Alpha",
          "Zen",
          "Crypto",
          "Liquid",
          "Neon",
          "Void",
          "Cyber",
          "Iron",
          "Gold",
          "Silver",
          "Sniper",
          "Flash",
          "Shadow",
          "Dark",
          "Light",
        ];
        const nouns = [
          "Whale",
          "Sniper",
          "Trader",
          "Bull",
          "Bear",
          "Wolf",
          "Hawk",
          "Shark",
          "Titan",
          "Nomad",
          "Pulse",
          "Ghost",
          "Apex",
          "Ronin",
        ];
        const adj = adjs[Math.floor(Math.random() * adjs.length)];
        const noun = nouns[Math.floor(Math.random() * nouns.length)];
        const num = Math.floor(Math.random() * 900) + 100;
        return `${adj}_${noun}_${num}`;
      }

      async function hashPassword(password) {
        const msgUint8 = new TextEncoder().encode(password);
        const hashBuffer = await crypto.subtle.digest("SHA-256", msgUint8);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
      }

      // --- Archive Forex Factory events into permanent history, so trades
      // from past weeks can eventually be correlated against real news
      // (the upstream feed itself only ever exposes "this week"). ---
      async function archiveNewsEvents(env, events) {
        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS news_events (
            id TEXT PRIMARY KEY,
            title TEXT,
            country TEXT,
            date TEXT,
            impact TEXT
          )
        `,
        ).run();

        const stmt = env.DB.prepare(
          "INSERT INTO news_events (id, title, country, date, impact) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
        );
        const rows = [];
        for (const ev of events) {
          if (!ev || !ev.date || !ev.country || !ev.title) continue;
          const id = `${ev.country}|${ev.date}|${ev.title}`;
          rows.push(stmt.bind(id, ev.title, ev.country, ev.date, ev.impact || "Low"));
        }
        for (let i = 0; i < rows.length; i += 50) {
          await env.DB.batch(rows.slice(i, i + 50));
        }
      }

      // --- Notification helper (reactions, comments, follows) ---
      async function createNotification(
        env,
        { recipient_user_id, actor_user_id, type, post_id = null, extra = null },
      ) {
        if (!recipient_user_id || recipient_user_id === actor_user_id) return;

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS notifications (
            id TEXT PRIMARY KEY,
            recipient_user_id TEXT,
            actor_user_id TEXT,
            actor_username TEXT,
            type TEXT,
            post_id TEXT,
            extra TEXT,
            is_read INTEGER DEFAULT 0,
            created_at INTEGER
          )
        `,
        ).run();

        const actor = await env.DB.prepare(
          "SELECT username FROM users WHERE id = ?",
        )
          .bind(actor_user_id)
          .first();
        const actorUsername = actor ? actor.username : "Someone";

        await env.DB.prepare(
          "INSERT INTO notifications (id, recipient_user_id, actor_user_id, actor_username, type, post_id, extra, is_read, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)",
        )
          .bind(
            crypto.randomUUID(),
            recipient_user_id,
            actor_user_id,
            actorUsername,
            type,
            post_id || null,
            extra || null,
            Math.floor(Date.now() / 1000),
          )
          .run();
      }

      // Finds @username mentions in a post/comment and notifies each
      // mentioned user (case-insensitive; self-mentions are skipped inside
      // createNotification).
      async function notifyMentions(env, { content, actor_user_id, post_id }) {
        if (!content) return;
        const handles = [
          ...new Set(
            (content.match(/@([a-zA-Z0-9_]+)/g) || []).map((m) =>
              m.slice(1).toLowerCase(),
            ),
          ),
        ];
        if (handles.length === 0) return;

        const placeholders = handles.map(() => "?").join(",");
        const { results } = await env.DB.prepare(
          `SELECT id FROM users WHERE LOWER(username) IN (${placeholders})`,
        )
          .bind(...handles)
          .all();

        for (const u of results || []) {
          try {
            await createNotification(env, {
              recipient_user_id: u.id,
              actor_user_id,
              type: "mention",
              post_id,
              extra: content.slice(0, 80),
            });
          } catch (e) {}
        }
      }

      async function setupMasterTables(env) {
        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE,
            password_hash TEXT,
            token TEXT UNIQUE,
            username TEXT
          )
        `,
        ).run();
        try {
          await env.DB.prepare(
            "ALTER TABLE users ADD COLUMN username TEXT",
          ).run();
        } catch (e) {}
        try {
          await env.DB.prepare(
            "ALTER TABLE users ADD COLUMN created_at INTEGER",
          ).run();
        } catch (e) {}
        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS user_accounts (
            user_id TEXT,
            license_key TEXT,
            alias TEXT,
            PRIMARY KEY (user_id, license_key)
          )
        `,
        ).run();
      }

      // --- Helper for Auth ---
      async function authenticateUser(request, env) {
        await setupMasterTables(env);
        const authHeader = request.headers.get("Authorization");
        const urlParams = new URL(request.url).searchParams;

        let token = authHeader;
        if (!token && urlParams.get("token")) {
          token = urlParams.get("token");
        }

        // 1. Check Master Token (Web Dashboard)
        if (token && !token.includes(":")) {
          const user = await env.DB.prepare(
            "SELECT id FROM users WHERE token = ?",
          )
            .bind(token)
            .first();
          if (user) return user.id;
        }

        // 2. Check Email:Password (EA)
        if (token && token.includes(":")) {
          const [email, password] = token.split(":");
          const hash = await hashPassword(password);
          const user = await env.DB.prepare(
            "SELECT id FROM users WHERE email = ? AND password_hash = ?",
          )
            .bind(email, hash)
            .first();
          if (user) return user.id;
        }

        return null;
      }

      // --- Admin auth: separate from user auth entirely, gated by the
      // ADMIN_PASSWORD secret (set in the Cloudflare dashboard, never
      // committed to source). ---
      function isAdminAuthed(request, env) {
        if (!env.ADMIN_PASSWORD) return false;
        const supplied = request.headers.get("Authorization") || "";
        return supplied === env.ADMIN_PASSWORD;
      }

      if (request.method === "POST" && action === "admin_login") {
        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }
        if (!env.ADMIN_PASSWORD) {
          return new Response(
            JSON.stringify({ error: "ADMIN_PASSWORD not configured." }),
            { status: 500, headers: corsHeaders },
          );
        }
        if (body.password !== env.ADMIN_PASSWORD) {
          return new Response(JSON.stringify({ success: false }), {
            status: 401,
            headers: corsHeaders,
          });
        }
        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      if (request.method === "GET" && action === "admin_stats") {
        if (!isAdminAuthed(request, env)) {
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });
        }
        await setupMasterTables(env);

        const nowSec = Math.floor(Date.now() / 1000);
        const day7 = nowSec - 7 * 24 * 60 * 60;
        const day1 = nowSec - 24 * 60 * 60;
        const day30 = nowSec - 30 * 24 * 60 * 60;

        const totalUsers = await env.DB.prepare(
          "SELECT COUNT(*) AS c FROM users",
        ).first();
        const totalAccounts = await env.DB.prepare(
          "SELECT COUNT(DISTINCT license_key) AS c FROM user_accounts",
        ).first();
        const newUsers7d = await env.DB.prepare(
          "SELECT COUNT(*) AS c FROM users WHERE created_at >= ?",
        )
          .bind(day7)
          .first();
        const newUsers30d = await env.DB.prepare(
          "SELECT COUNT(*) AS c FROM users WHERE created_at >= ?",
        )
          .bind(day30)
          .first();

        let totalTrades = { c: 0 };
        let trades24h = { c: 0 };
        let trades7d = { c: 0 };
        let activeAccounts7d = { c: 0 };
        try {
          totalTrades = await env.DB.prepare(
            "SELECT COUNT(*) AS c FROM trades",
          ).first();
          trades24h = await env.DB.prepare(
            "SELECT COUNT(*) AS c FROM trades WHERE close_time >= ?",
          )
            .bind(day1)
            .first();
          trades7d = await env.DB.prepare(
            "SELECT COUNT(*) AS c FROM trades WHERE close_time >= ?",
          )
            .bind(day7)
            .first();
          activeAccounts7d = await env.DB.prepare(
            "SELECT COUNT(DISTINCT license_key) AS c FROM trades WHERE close_time >= ?",
          )
            .bind(day7)
            .first();
        } catch (e) {}

        let communityPostsTotal = { c: 0 };
        let communityPosts7d = { c: 0 };
        try {
          communityPostsTotal = await env.DB.prepare(
            "SELECT COUNT(*) AS c FROM community_posts",
          ).first();
          communityPosts7d = await env.DB.prepare(
            "SELECT COUNT(*) AS c FROM community_posts WHERE created_at >= ?",
          )
            .bind(day7)
            .first();
        } catch (e) {}

        let killSwitchActive = { c: 0 };
        try {
          killSwitchActive = await env.DB.prepare(
            "SELECT COUNT(*) AS c FROM user_settings WHERE kill_switch_active = 1",
          ).first();
        } catch (e) {}

        let profitLimitActive = { c: 0 };
        try {
          profitLimitActive = await env.DB.prepare(
            "SELECT COUNT(*) AS c FROM user_settings WHERE daily_profit_limit_active = 1",
          ).first();
        } catch (e) {}

        let aiCoachTotal = { c: 0 };
        try {
          aiCoachTotal = await env.DB.prepare(
            "SELECT COALESCE(SUM(analyses_count), 0) AS c FROM ai_limits",
          ).first();
        } catch (e) {}

        let weeklyReportsTotal = { c: 0 };
        try {
          weeklyReportsTotal = await env.DB.prepare(
            "SELECT COUNT(*) AS c FROM weekly_reports",
          ).first();
        } catch (e) {}

        return new Response(
          JSON.stringify({
            total_users: totalUsers.c,
            total_accounts: totalAccounts.c,
            new_users_7d: newUsers7d.c,
            new_users_30d: newUsers30d.c,
            total_trades: totalTrades.c,
            trades_24h: trades24h.c,
            trades_7d: trades7d.c,
            active_accounts_7d: activeAccounts7d.c,
            community_posts_total: communityPostsTotal.c,
            community_posts_7d: communityPosts7d.c,
            kill_switch_active_accounts: killSwitchActive.c,
            daily_profit_limit_active_accounts: profitLimitActive.c,
            ai_coach_analyses_total: aiCoachTotal.c,
            weekly_reports_total: weeklyReportsTotal.c,
          }),
          { headers: corsHeaders },
        );
      }

      if (request.method === "GET" && action === "admin_users") {
        if (!isAdminAuthed(request, env)) {
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });
        }
        await setupMasterTables(env);

        const q = (url.searchParams.get("q") || "").trim();
        const limit = Math.min(
          parseInt(url.searchParams.get("limit")) || 50,
          200,
        );
        const offset = parseInt(url.searchParams.get("offset")) || 0;

        let whereClause = "";
        let params = [];
        if (q) {
          whereClause = "WHERE u.email LIKE ? OR u.username LIKE ?";
          params = [`%${q}%`, `%${q}%`];
        }

        const usersRes = await env.DB.prepare(
          `SELECT u.id, u.email, u.username, u.created_at
           FROM users u
           ${whereClause}
           ORDER BY u.created_at DESC
           LIMIT ? OFFSET ?`,
        )
          .bind(...params, limit, offset)
          .all();
        const users = usersRes.results || [];

        if (users.length > 0) {
          const ids = users.map((u) => u.id);
          const placeholders = ids.map(() => "?").join(",");

          const accCountsRes = await env.DB.prepare(
            `SELECT user_id, COUNT(*) AS c FROM user_accounts WHERE user_id IN (${placeholders}) GROUP BY user_id`,
          )
            .bind(...ids)
            .all();
          const accCountMap = {};
          (accCountsRes.results || []).forEach((r) => {
            accCountMap[r.user_id] = r.c;
          });

          let lastTradeMap = {};
          try {
            // license_key is "${user_id}:${account_id}" - match by prefix.
            const likeClauses = ids.map(() => "license_key LIKE ?").join(" OR ");
            const likeParams = ids.map((id) => `${id}:%`);
            const lastTradeRes = await env.DB.prepare(
              `SELECT license_key, MAX(close_time) AS last_close FROM trades WHERE ${likeClauses} GROUP BY license_key`,
            )
              .bind(...likeParams)
              .all();
            (lastTradeRes.results || []).forEach((r) => {
              const uid = (r.license_key || "").split(":")[0];
              if (!lastTradeMap[uid] || r.last_close > lastTradeMap[uid]) {
                lastTradeMap[uid] = r.last_close;
              }
            });
          } catch (e) {}

          users.forEach((u) => {
            u.linked_accounts = accCountMap[u.id] || 0;
            u.last_trade_at = lastTradeMap[u.id] || null;
          });
        }

        const totalRes = await env.DB.prepare(
          `SELECT COUNT(*) AS c FROM users u ${whereClause}`,
        )
          .bind(...params)
          .first();

        return new Response(
          JSON.stringify({ users, total: totalRes.c, limit, offset }),
          { headers: corsHeaders },
        );
      }

      // --- ADMIN: Reset user password ---
      if (request.method === "POST" && action === "admin_reset_password") {
        if (!isAdminAuthed(request, env)) {
          return new Response("Unauthorized", { status: 401, headers: corsHeaders });
        }
        await setupMasterTables(env);

        const targetUserId = url.searchParams.get("user_id");
        const newPassword = url.searchParams.get("new_password");

        if (!targetUserId || !newPassword) {
          return new Response(JSON.stringify({ error: "Missing user_id or new_password" }), { status: 400, headers: corsHeaders });
        }

        const targetUser = await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(targetUserId).first();
        if (!targetUser) {
          return new Response(JSON.stringify({ error: "User not found." }), { status: 404, headers: corsHeaders });
        }

        const newHash = await hashPassword(newPassword);
        await env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(newHash, targetUserId).run();

        return new Response(JSON.stringify({ success: true }), { headers: corsHeaders });
      }

      // --- ADMIN: permanently delete a user and everything tied to them ---
      if (request.method === "DELETE" && action === "admin_delete_user") {
        if (!isAdminAuthed(request, env)) {
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });
        }
        await setupMasterTables(env);

        const targetUserId = url.searchParams.get("user_id");
        if (!targetUserId) {
          return new Response("Missing user_id", {
            status: 400,
            headers: corsHeaders,
          });
        }

        const targetUser = await env.DB.prepare(
          "SELECT id, email FROM users WHERE id = ?",
        )
          .bind(targetUserId)
          .first();
        if (!targetUser) {
          return new Response(
            JSON.stringify({ error: "User not found." }),
            { status: 404, headers: corsHeaders },
          );
        }

        const likeKey = `${targetUserId}:%`;

        // Tables keyed by license_key ("<user_id>:<account_id>") - every
        // account this user ever linked, in one shot via LIKE, instead of
        // looping per account_id.
        const licenseKeyTables = [
          "trades",
          "journal",
          "trade_notes",
          "trade_strategies",
          "trade_checklist_results",
          "trade_images",
          "user_settings",
          "account_balances",
          "weekly_reports",
          "coach_archives",
        ];
        for (const table of licenseKeyTables) {
          try {
            await env.DB.prepare(
              `DELETE FROM ${table} WHERE license_key LIKE ?`,
            )
              .bind(likeKey)
              .run();
          } catch (e) {}
        }

        // ai_limits stores the raw user_id in its license_key column (not
        // the "<user_id>:<account_id>" composite), so it needs an exact
        // match instead of the LIKE prefix used above.
        try {
          await env.DB.prepare("DELETE FROM ai_limits WHERE license_key = ?")
            .bind(targetUserId)
            .run();
        } catch (e) {}

        // Tables keyed directly by user_id.
        const userIdTables = [
          "user_accounts",
          "strategy_definitions",
          "strategy_checklist_items",
          "community_posts",
          "community_likes",
          "community_comments",
        ];
        for (const table of userIdTables) {
          try {
            await env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ?`)
              .bind(targetUserId)
              .run();
          } catch (e) {}
        }

        try {
          await env.DB.prepare(
            "DELETE FROM community_follows WHERE follower_user_id = ? OR followee_user_id = ?",
          )
            .bind(targetUserId, targetUserId)
            .run();
        } catch (e) {}

        try {
          await env.DB.prepare(
            "DELETE FROM notifications WHERE recipient_user_id = ? OR actor_user_id = ?",
          )
            .bind(targetUserId, targetUserId)
            .run();
        } catch (e) {}

        await env.DB.prepare("DELETE FROM users WHERE id = ?")
          .bind(targetUserId)
          .run();

        return new Response(
          JSON.stringify({ success: true, deleted_email: targetUser.email }),
          { headers: corsHeaders },
        );
      }

      // --- MASTER ACCOUNT ROUTES ---
      if (request.method === "POST" && action === "register") {
        await setupMasterTables(env);
        const body = await request.json();
        if (!body.email || !body.password)
          return new Response("Email and password required", {
            status: 400,
            headers: corsHeaders,
          });

        const existing = await env.DB.prepare(
          "SELECT email FROM users WHERE email = ?",
        )
          .bind(body.email)
          .first();
        if (existing)
          return new Response(
            JSON.stringify({ error: "Email already registered" }),
            { status: 400, headers: corsHeaders },
          );

        const id = crypto.randomUUID();
        const hash = await hashPassword(body.password);
        const token = crypto.randomUUID();
        const username = generateRandomUsername();

        await env.DB.prepare(
          "INSERT INTO users (id, email, password_hash, token, username, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
          .bind(id, body.email, hash, token, username, Math.floor(Date.now() / 1000))
          .run();

        return new Response(
          JSON.stringify({ success: true, token, email: body.email, username }),
          { headers: corsHeaders },
        );
      }

      if (request.method === "POST" && action === "login") {
        await setupMasterTables(env);
        const body = await request.json();
        if (!body.email || !body.password)
          return new Response("Email and password required", {
            status: 400,
            headers: corsHeaders,
          });

        const hash = await hashPassword(body.password);
        const user = await env.DB.prepare(
          "SELECT id, email, token, username FROM users WHERE email = ? AND password_hash = ?",
        )
          .bind(body.email, hash)
          .first();

        if (!user)
          return new Response(
            JSON.stringify({ error: "Invalid email or password" }),
            { status: 401, headers: corsHeaders },
          );

        let username = user.username;
        if (!username) {
          username = generateRandomUsername();
          await env.DB.prepare("UPDATE users SET username = ? WHERE id = ?")
            .bind(username, user.id)
            .run();
        }

        return new Response(
          JSON.stringify({
            success: true,
            token: user.token,
            email: user.email,
            username,
          }),
          { headers: corsHeaders },
        );
      }

      if (request.method === "GET" && action === "accounts") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        const { results } = await env.DB.prepare(
          "SELECT license_key, alias FROM user_accounts WHERE user_id = ?",
        )
          .bind(user_id)
          .all();
        return new Response(JSON.stringify(results), { headers: corsHeaders });
      }

      // --- FOREX FACTORY NEWS PROXY ---
      // nfs.faireconomy.media is flaky for Cloudflare Workers specifically
      // (shared Workers IP ranges get rate-limited/blocked intermittently),
      // so we cache the last good response in D1 and fall back to it
      // instead of showing "no news" whenever the live fetch fails.
      if (request.method === "GET" && action === "news") {
        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS news_cache (
            id INTEGER PRIMARY KEY,
            data TEXT,
            fetched_at INTEGER
          )
        `,
        ).run();

        async function fetchLiveNews() {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 8000);
          try {
            const ffResponse = await fetch(
              "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
              {
                headers: {
                  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
                  Accept: "application/json",
                  Referer: "https://www.forexfactory.com/",
                },
                signal: controller.signal,
              },
            );
            if (!ffResponse.ok) return null;
            const text = await ffResponse.text();
            const data = JSON.parse(text);
            if (!Array.isArray(data) || data.length === 0) return null;
            return { text, data };
          } catch (e) {
            return null;
          } finally {
            clearTimeout(timeout);
          }
        }

        // One retry - a single transient failure shouldn't force a fallback
        // to (potentially days-old) cached data if the second try succeeds.
        let live = await fetchLiveNews();
        if (!live) live = await fetchLiveNews();

        if (live) {
          try {
            await env.DB.prepare(
              "INSERT INTO news_cache (id, data, fetched_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, fetched_at=excluded.fetched_at",
            )
              .bind(live.text, Math.floor(Date.now() / 1000))
              .run();
          } catch (e) {}

          // Archive into a permanent history table too, since the upstream
          // API only ever exposes "this week" - this is how we build up
          // enough historical coverage to correlate trades with news over
          // time (see action=news_history / the correlation panel).
          try {
            await archiveNewsEvents(env, live.data);
          } catch (e) {}

          return new Response(live.text, { headers: corsHeaders });
        }

        // Live fetch failed twice - serve the last known-good cache instead
        // of an empty ticker, as long as it's not absurdly stale (7 days).
        try {
          const cached = await env.DB.prepare(
            "SELECT data, fetched_at FROM news_cache WHERE id = 1",
          ).first();
          const maxAge = 7 * 24 * 60 * 60;
          if (cached && Date.now() / 1000 - cached.fetched_at < maxAge) {
            return new Response(cached.data, { headers: corsHeaders });
          }
        } catch (e) {}

        return new Response(
          JSON.stringify({ error: "Failed to fetch news." }),
          { status: 500, headers: corsHeaders },
        );
      }

      // --- NEWS HISTORY (for trade/news correlation) ---
      // Serves the archived events built up by action=news over time.
      // Public market data, same as action=news - no auth required.
      if (request.method === "GET" && action === "news_history") {
        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS news_events (
            id TEXT PRIMARY KEY,
            title TEXT,
            country TEXT,
            date TEXT,
            impact TEXT
          )
        `,
        ).run();

        const daysParam = parseInt(url.searchParams.get("days")) || 180;
        const sinceDate = new Date(
          Date.now() - daysParam * 24 * 60 * 60 * 1000,
        ).toISOString();

        const { results } = await env.DB.prepare(
          "SELECT title, country, date, impact FROM news_events WHERE date >= ? ORDER BY date ASC LIMIT 5000",
        )
          .bind(sinceDate)
          .all();

        return new Response(JSON.stringify(results || []), {
          headers: corsHeaders,
        });
      }

      // --- COMMUNITY FEED ROUTES ---
      if (request.method === "POST" && action === "community_post") {
        try {
          const user_id = await authenticateUser(request, env);
          if (!user_id)
            return new Response("Unauthorized", {
              status: 401,
              headers: corsHeaders,
            });

          let body;
          try {
            body = await request.json();
          } catch (e) {
            return new Response("Invalid JSON", {
              status: 400,
              headers: corsHeaders,
            });
          }

          // Get or assign username
          let user = await env.DB.prepare(
            "SELECT username FROM users WHERE id = ?",
          )
            .bind(user_id)
            .first();
          let username = user ? user.username : null;
          if (!username) {
            username = generateRandomUsername();
            await env.DB.prepare("UPDATE users SET username = ? WHERE id = ?")
              .bind(username, user_id)
              .run();
          }

          await env.DB.prepare(
            `
          CREATE TABLE IF NOT EXISTS community_posts (
            id TEXT PRIMARY KEY,
            user_id TEXT,
            username TEXT,
            content TEXT,
            trade_data TEXT,
            image_urls TEXT,
            likes INTEGER DEFAULT 0,
            fire_count INTEGER DEFAULT 0,
            flex_count INTEGER DEFAULT 0,
            created_at INTEGER
          )
        `,
          ).run();
          try {
            await env.DB.prepare(
              "ALTER TABLE community_posts ADD COLUMN fire_count INTEGER DEFAULT 0",
            ).run();
          } catch (e) {}
          try {
            await env.DB.prepare(
              "ALTER TABLE community_posts ADD COLUMN flex_count INTEGER DEFAULT 0",
            ).run();
          } catch (e) {}

          const post_id = crypto.randomUUID();
          const created_at = Math.floor(Date.now() / 1000);

          await env.DB.prepare(
            "INSERT INTO community_posts (id, user_id, username, content, trade_data, image_urls, likes, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
          )
            .bind(
              post_id,
              user_id,
              username,
              body.content || "",
              JSON.stringify(body.trade_data || null),
              JSON.stringify(body.image_urls || []),
              created_at,
            )
            .run();

          try {
            await notifyMentions(env, {
              content: body.content || "",
              actor_user_id: user_id,
              post_id,
            });
          } catch (e) {}

          return new Response(JSON.stringify({ success: true, post_id }), {
            headers: corsHeaders,
          });
        } catch (e) {
          return new Response(e.message, { status: 500, headers: corsHeaders });
        }
      }

      // Reaction type -> counter column on community_posts. Whitelisted
      // because column names can't be parameterized in SQL.
      const REACTION_COLUMNS = {
        heart: "likes",
        fire: "fire_count",
        flex: "flex_count",
      };

      if (request.method === "POST" && action === "community_like") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }
        if (!body.post_id)
          return new Response("Missing post_id", {
            status: 400,
            headers: corsHeaders,
          });

        const reaction = REACTION_COLUMNS[body.reaction] ? body.reaction : "heart";
        const column = REACTION_COLUMNS[reaction];

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS community_likes (
            post_id TEXT,
            user_id TEXT,
            reaction TEXT DEFAULT 'heart',
            PRIMARY KEY (post_id, user_id)
          )
        `,
        ).run();
        try {
          await env.DB.prepare(
            "ALTER TABLE community_likes ADD COLUMN reaction TEXT DEFAULT 'heart'",
          ).run();
        } catch (e) {}
        try {
          await env.DB.prepare(
            "ALTER TABLE community_posts ADD COLUMN fire_count INTEGER DEFAULT 0",
          ).run();
        } catch (e) {}
        try {
          await env.DB.prepare(
            "ALTER TABLE community_posts ADD COLUMN flex_count INTEGER DEFAULT 0",
          ).run();
        } catch (e) {}

        const existing = await env.DB.prepare(
          "SELECT reaction FROM community_likes WHERE post_id = ? AND user_id = ?",
        )
          .bind(body.post_id, user_id)
          .first();

        if (existing && existing.reaction === reaction) {
          // Same reaction clicked again -> remove it
          await env.DB.prepare(
            "DELETE FROM community_likes WHERE post_id = ? AND user_id = ?",
          )
            .bind(body.post_id, user_id)
            .run();
          await env.DB.prepare(
            `UPDATE community_posts SET ${column} = max(0, ${column} - 1) WHERE id = ?`,
          )
            .bind(body.post_id)
            .run();
          return new Response(
            JSON.stringify({ success: true, active: false, reaction }),
            { headers: corsHeaders },
          );
        } else if (existing) {
          // Switching from a different reaction to this one
          const oldColumn = REACTION_COLUMNS[existing.reaction] || "likes";
          await env.DB.prepare(
            "UPDATE community_likes SET reaction = ? WHERE post_id = ? AND user_id = ?",
          )
            .bind(reaction, body.post_id, user_id)
            .run();
          await env.DB.prepare(
            `UPDATE community_posts SET ${oldColumn} = max(0, ${oldColumn} - 1) WHERE id = ?`,
          )
            .bind(body.post_id)
            .run();
          await env.DB.prepare(
            `UPDATE community_posts SET ${column} = ${column} + 1 WHERE id = ?`,
          )
            .bind(body.post_id)
            .run();
          return new Response(
            JSON.stringify({ success: true, active: true, reaction }),
            { headers: corsHeaders },
          );
        } else {
          // New reaction
          await env.DB.prepare(
            "INSERT INTO community_likes (post_id, user_id, reaction) VALUES (?, ?, ?)",
          )
            .bind(body.post_id, user_id, reaction)
            .run();
          await env.DB.prepare(
            `UPDATE community_posts SET ${column} = ${column} + 1 WHERE id = ?`,
          )
            .bind(body.post_id)
            .run();

          // Notify the post owner (unless reacting to your own post).
          try {
            const post = await env.DB.prepare(
              "SELECT user_id FROM community_posts WHERE id = ?",
            )
              .bind(body.post_id)
              .first();
            if (post && post.user_id !== user_id) {
              await createNotification(env, {
                recipient_user_id: post.user_id,
                actor_user_id: user_id,
                type: "reaction",
                post_id: body.post_id,
                extra: reaction,
              });
            }
          } catch (e) {}

          return new Response(
            JSON.stringify({ success: true, active: true, reaction }),
            { headers: corsHeaders },
          );
        }
      }

      // --- FOLLOW / UNFOLLOW A COMMUNITY USER ---
      if (request.method === "POST" && action === "community_follow") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }
        if (!body.target_user_id || body.target_user_id === user_id) {
          return new Response("Invalid target_user_id", {
            status: 400,
            headers: corsHeaders,
          });
        }

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS community_follows (
            follower_user_id TEXT,
            followee_user_id TEXT,
            created_at INTEGER,
            PRIMARY KEY (follower_user_id, followee_user_id)
          )
        `,
        ).run();

        const existing = await env.DB.prepare(
          "SELECT 1 FROM community_follows WHERE follower_user_id = ? AND followee_user_id = ?",
        )
          .bind(user_id, body.target_user_id)
          .first();

        if (existing) {
          await env.DB.prepare(
            "DELETE FROM community_follows WHERE follower_user_id = ? AND followee_user_id = ?",
          )
            .bind(user_id, body.target_user_id)
            .run();
          return new Response(
            JSON.stringify({ success: true, following: false }),
            { headers: corsHeaders },
          );
        } else {
          await env.DB.prepare(
            "INSERT INTO community_follows (follower_user_id, followee_user_id, created_at) VALUES (?, ?, ?)",
          )
            .bind(user_id, body.target_user_id, Math.floor(Date.now() / 1000))
            .run();

          try {
            await createNotification(env, {
              recipient_user_id: body.target_user_id,
              actor_user_id: user_id,
              type: "follow",
            });
          } catch (e) {}

          return new Response(
            JSON.stringify({ success: true, following: true }),
            { headers: corsHeaders },
          );
        }
      }

      if (request.method === "GET" && action === "community_feed") {
        try {
          const user_id = await authenticateUser(request, env);
          if (!user_id)
            return new Response("Unauthorized", {
              status: 401,
              headers: corsHeaders,
            });

          await env.DB.prepare(
            `
          CREATE TABLE IF NOT EXISTS community_posts (
            id TEXT PRIMARY KEY,
            user_id TEXT,
            username TEXT,
            content TEXT,
            trade_data TEXT,
            image_urls TEXT,
            likes INTEGER DEFAULT 0,
            fire_count INTEGER DEFAULT 0,
            flex_count INTEGER DEFAULT 0,
            created_at INTEGER
          )
        `,
          ).run();
          try {
            await env.DB.prepare(
              "ALTER TABLE community_posts ADD COLUMN fire_count INTEGER DEFAULT 0",
            ).run();
          } catch (e) {}
          try {
            await env.DB.prepare(
              "ALTER TABLE community_posts ADD COLUMN flex_count INTEGER DEFAULT 0",
            ).run();
          } catch (e) {}

          await env.DB.prepare(
            `
          CREATE TABLE IF NOT EXISTS community_likes (
            post_id TEXT,
            user_id TEXT,
            reaction TEXT DEFAULT 'heart',
            PRIMARY KEY (post_id, user_id)
          )
        `,
          ).run();
          try {
            await env.DB.prepare(
              "ALTER TABLE community_likes ADD COLUMN reaction TEXT DEFAULT 'heart'",
            ).run();
          } catch (e) {}

          await env.DB.prepare(
            `
          CREATE TABLE IF NOT EXISTS community_comments (
            id TEXT PRIMARY KEY,
            post_id TEXT,
            user_id TEXT,
            username TEXT,
            content TEXT,
            created_at INTEGER
          )
        `,
          ).run();

          await env.DB.prepare(
            `
          CREATE TABLE IF NOT EXISTS community_follows (
            follower_user_id TEXT,
            followee_user_id TEXT,
            created_at INTEGER,
            PRIMARY KEY (follower_user_id, followee_user_id)
          )
        `,
          ).run();

          // Who the current user follows, for the "is_following" flag and
          // for scope=following filtering.
          const followsRes = await env.DB.prepare(
            "SELECT followee_user_id FROM community_follows WHERE follower_user_id = ?",
          )
            .bind(user_id)
            .all();
          const followedIds = (followsRes.results || []).map(
            (r) => r.followee_user_id,
          );
          const followedSet = new Set(followedIds);

          const scope = url.searchParams.get("scope");
          let results;
          if (scope === "following") {
            if (followedIds.length === 0) {
              results = [];
            } else {
              const placeholders = followedIds.map(() => "?").join(",");
              const followingRes = await env.DB.prepare(
                `SELECT * FROM community_posts WHERE user_id IN (${placeholders}) ORDER BY created_at DESC LIMIT 50`,
              )
                .bind(...followedIds)
                .all();
              results = followingRes.results;
            }
          } else {
            const allRes = await env.DB.prepare(
              "SELECT * FROM community_posts ORDER BY created_at DESC LIMIT 50",
            ).all();
            results = allRes.results;
          }

          // Fetch the current user's reaction (if any) per post
          const reactionRes = await env.DB.prepare(
            "SELECT post_id, reaction FROM community_likes WHERE user_id = ?",
          )
            .bind(user_id)
            .all();
          const reactionByPost = {};
          (reactionRes.results || []).forEach((r) => {
            reactionByPost[r.post_id] = r.reaction || "heart";
          });

          // Fetch comments for these posts
          const postsIds = results.map((r) => r.id);
          const commentsByPost = {};
          if (postsIds.length > 0) {
            const placeholders = postsIds.map(() => "?").join(",");
            const commentsRes = await env.DB.prepare(
              `SELECT * FROM community_comments WHERE post_id IN (${placeholders}) ORDER BY created_at ASC`,
            )
              .bind(...postsIds)
              .all();
            commentsRes.results.forEach((c) => {
              if (!commentsByPost[c.post_id]) commentsByPost[c.post_id] = [];
              commentsByPost[c.post_id].push(c);
            });
          }

          // Journaling streak badge: consecutive days (ending today or
          // yesterday, so a streak isn't lost before the day is over) that
          // this post's author logged at least one journal entry, across
          // any of their linked accounts.
          const authorIds = [...new Set(results.map((p) => p.user_id))];
          const streakByUser = {};
          if (authorIds.length > 0) {
            try {
              const since = new Date();
              since.setUTCDate(since.getUTCDate() - 40);
              const sinceStr = since.toISOString().split("T")[0];
              const journalRes = await env.DB.prepare(
                "SELECT DISTINCT license_key, date FROM journal WHERE date >= ?",
              )
                .bind(sinceStr)
                .all();
              const authorIdSet = new Set(authorIds);
              const daysByUser = {};
              (journalRes.results || []).forEach((r) => {
                const uid = (r.license_key || "").split(":")[0];
                if (!authorIdSet.has(uid)) return;
                if (!daysByUser[uid]) daysByUser[uid] = new Set();
                daysByUser[uid].add(r.date);
              });

              const todayStr = new Date().toISOString().split("T")[0];
              const yesterdayDate = new Date();
              yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
              const yesterdayStr = yesterdayDate.toISOString().split("T")[0];

              for (const uid of Object.keys(daysByUser)) {
                const days = daysByUser[uid];
                let cursor;
                if (days.has(todayStr)) cursor = new Date(`${todayStr}T00:00:00Z`);
                else if (days.has(yesterdayStr))
                  cursor = new Date(`${yesterdayStr}T00:00:00Z`);
                else continue; // streak already broken today - no badge

                let streak = 0;
                while (true) {
                  const dStr = cursor.toISOString().split("T")[0];
                  if (!days.has(dStr)) break;
                  streak++;
                  cursor.setUTCDate(cursor.getUTCDate() - 1);
                }
                streakByUser[uid] = streak;
              }
            } catch (e) {}
          }

          const feed = results.map((post) => {
            let parsedTrade = null;
            let parsedImages = [];
            try {
              parsedTrade = JSON.parse(post.trade_data || "null");
            } catch (e) {}
            try {
              parsedImages = JSON.parse(post.image_urls || "[]");
            } catch (e) {}

            return {
              ...post,
              reactions: {
                heart: post.likes || 0,
                fire: post.fire_count || 0,
                flex: post.flex_count || 0,
              },
              user_reaction: reactionByPost[post.id] || null,
              is_owner: post.user_id === user_id,
              is_following: followedSet.has(post.user_id),
              trade_data: parsedTrade,
              image_urls: parsedImages,
              comments: commentsByPost[post.id] || [],
              journal_streak: streakByUser[post.user_id] || 0,
            };
          });

          return new Response(JSON.stringify(feed), { headers: corsHeaders });
        } catch (e) {
          return new Response(e.message, { status: 500, headers: corsHeaders });
        }
      }

      // --- COMMUNITY LEADERBOARD (weekly, Mon 00:00 UTC - now) ---
      if (request.method === "GET" && action === "community_leaderboard") {
        try {
          const user_id = await authenticateUser(request, env);
          if (!user_id)
            return new Response("Unauthorized", {
              status: 401,
              headers: corsHeaders,
            });

          const now = new Date();
          const day = now.getUTCDay(); // 0=Sun .. 6=Sat
          const daysToMonday = day === 0 ? -6 : 1 - day;
          const weekStart = Math.floor(
            Date.UTC(
              now.getUTCFullYear(),
              now.getUTCMonth(),
              now.getUTCDate() + daysToMonday,
            ) / 1000,
          );

          const { results: rows } = await env.DB.prepare(
            "SELECT ticket, license_key, symbol, side, net_profit, open_time, close_time FROM trades WHERE close_time >= ?",
          )
            .bind(weekStart)
            .all();

          if (!rows.length) {
            return new Response(
              JSON.stringify({
                commissions: [],
                gain_pct: [],
                biggest_win: [],
                most_trades: [],
                hold_ratio: [],
                week_start: weekStart,
              }),
              { headers: corsHeaders },
            );
          }

          // Same encoding scheme the MT5 EA/client use: side may be
          // "BUY_USD_<gross_profit>_<balance_after>" — commission = net - gross.
          function parseTrade(t) {
            const netProfit = parseFloat(t.net_profit) || 0;
            let grossProfit = netProfit;
            let balanceAfter = null;
            const side = t.side || "";
            if (side.includes("_")) {
              const parts = side.split("_");
              if (parts.length > 2 && !isNaN(parseFloat(parts[2]))) {
                grossProfit = parseFloat(parts[2]);
              }
              if (parts.length > 3 && !isNaN(parseFloat(parts[3]))) {
                const ba = parseFloat(parts[3]);
                if (ba > 0) balanceAfter = ba;
              }
            }
            return { netProfit, commission: netProfit - grossProfit, balanceAfter };
          }

          function compareTicketsAsc(a, b) {
            const sa = String(a ?? "").split(".")[0].trim();
            const sb = String(b ?? "").split(".")[0].trim();
            if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
              const ba = BigInt(sa);
              const bb = BigInt(sb);
              return ba < bb ? -1 : ba > bb ? 1 : 0;
            }
            return sa.localeCompare(sb);
          }

          const perAccount = {};
          for (const t of rows) {
            const normTicket = String(t.ticket ?? "").split(".")[0];
            const { netProfit, commission, balanceAfter } = parseTrade(t);
            if (!perAccount[t.license_key]) {
              perAccount[t.license_key] = {
                seenTickets: new Set(),
                trades: [],
                netSum: 0,
                commSum: 0,
                count: 0,
                maxWin: -Infinity,
                maxWinSymbol: "",
                winHoldSum: 0,
                winHoldCount: 0,
                lossHoldSum: 0,
                lossHoldCount: 0,
              };
            }
            const a = perAccount[t.license_key];
            if (normTicket && a.seenTickets.has(normTicket)) continue;
            if (normTicket) a.seenTickets.add(normTicket);
            a.trades.push({
              ticket: normTicket,
              openTime: Number(t.open_time) || Number(t.close_time) || 0,
              closeTime: Number(t.close_time) || 0,
              netProfit,
              absComm: Math.abs(commission),
              balanceAfter,
            });
            a.netSum += netProfit;
            a.commSum += Math.abs(commission);
            a.count += 1;
            if (netProfit > a.maxWin) {
              a.maxWin = netProfit;
              a.maxWinSymbol = t.symbol || "";
            }
            const holdSec = (t.close_time || 0) - (t.open_time || 0);
            if (holdSec > 0) {
              if (netProfit > 0) {
                a.winHoldSum += holdSec;
                a.winHoldCount += 1;
              } else {
                a.lossHoldSum += holdSec;
                a.lossHoldCount += 1;
              }
            }
          }

          const licenseKeys = Object.keys(perAccount);

          const balMap = {};
          try {
            const placeholders = licenseKeys.map(() => "?").join(",");
            const balRows = await env.DB
              .prepare(
                `SELECT license_key, balance FROM account_balances WHERE license_key IN (${placeholders})`,
              )
              .bind(...licenseKeys)
              .all();
            (balRows.results || []).forEach((r) => {
              balMap[r.license_key] = r.balance;
            });
          } catch (e) {}

          const userIds = [...new Set(licenseKeys.map((lk) => lk.split(":")[0]))];
          const userMap = {};
          if (userIds.length) {
            const placeholders = userIds.map(() => "?").join(",");
            const uRows = await env.DB
              .prepare(`SELECT id, username FROM users WHERE id IN (${placeholders})`)
              .bind(...userIds)
              .all();
            (uRows.results || []).forEach((u) => {
              userMap[u.id] = u.username || "Trader";
            });
          }

          const perUser = {};
          for (const lk of licenseKeys) {
            const uid = lk.split(":")[0];
            const a = perAccount[lk];
            if (!perUser[uid]) {
              perUser[uid] = {
                username: userMap[uid] || "Trader",
                commSum: 0,
                count: 0,
                netSum: 0,
                balanceStart: 0,
                hasBalance: false,
                maxWin: -Infinity,
                maxWinSymbol: "",
                winHoldSum: 0,
                winHoldCount: 0,
                lossHoldSum: 0,
                lossHoldCount: 0,
              };
            }
            const u = perUser[uid];
            u.commSum += a.commSum;
            u.count += a.count;
            u.netSum += a.netSum;
            const currentBal = balMap[lk];
            // Compute true weekly basis (starting balance + external deposits) directly
            // from per-deal balance_after snapshots so mid-week withdrawals don't distort Gain %.
            let accBasis = null;
            if (a.trades && a.trades.length > 0) {
              const sorted = [...a.trades].sort((x, y) =>
                x.closeTime !== y.closeTime
                  ? x.closeTime - y.closeTime
                  : compareTicketsAsc(x.ticket, y.ticket),
              );
              if (sorted[0].balanceAfter !== null) {
                const startBal = parseFloat(
                  (sorted[0].balanceAfter - sorted[0].netProfit).toFixed(2),
                );
                if (startBal > 0) {
                  const byOpen = [...sorted].sort((x, y) => x.openTime - y.openTime);
                  let openPtr = 0;
                  let activeOpenComm = 0;
                  let prevBalAfter = startBal;
                  let pendingCommDip = 0;
                  let deposits = 0;
                  for (let i = 0; i < sorted.length; i++) {
                    const tr = sorted[i];
                    while (openPtr < byOpen.length && byOpen[openPtr].openTime <= tr.closeTime) {
                      activeOpenComm += byOpen[openPtr].absComm;
                      openPtr++;
                    }
                    activeOpenComm = Math.max(0, activeOpenComm - tr.absComm);
                    if (tr.balanceAfter !== null) {
                      const balBefore = parseFloat((tr.balanceAfter - tr.netProfit).toFixed(2));
                      const diff = parseFloat((balBefore - prevBalAfter).toFixed(2));
                      if (diff < -0.01) {
                        if (Math.abs(diff) <= activeOpenComm + 0.05) {
                          pendingCommDip = parseFloat((pendingCommDip + Math.abs(diff)).toFixed(2));
                        }
                      } else if (diff > 0.01) {
                        let rem = diff;
                        if (pendingCommDip > 0) {
                          const abs = Math.min(rem, pendingCommDip);
                          pendingCommDip = parseFloat((pendingCommDip - abs).toFixed(2));
                          rem = parseFloat((rem - abs).toFixed(2));
                        }
                        if (rem > 0.01 && i > 0 && tr.openTime <= sorted[i - 1].closeTime && rem <= tr.absComm + 0.05) {
                          rem = 0;
                        }
                        if (rem > 0.05) {
                          deposits = parseFloat((deposits + rem).toFixed(2));
                        }
                      }
                      prevBalAfter = tr.balanceAfter;
                    }
                  }
                  accBasis = startBal + deposits;
                }
              }
            }
            if (accBasis !== null && accBasis > 0) {
              u.balanceStart += accBasis;
              u.hasBalance = true;
            } else if (currentBal !== undefined && currentBal !== null) {
              u.balanceStart += currentBal - a.netSum;
              u.hasBalance = true;
            }
            if (a.maxWin > u.maxWin) {
              u.maxWin = a.maxWin;
              u.maxWinSymbol = a.maxWinSymbol;
            }
            u.winHoldSum += a.winHoldSum;
            u.winHoldCount += a.winHoldCount;
            u.lossHoldSum += a.lossHoldSum;
            u.lossHoldCount += a.lossHoldCount;
          }

          const users = Object.values(perUser);

          const commissions = users
            .filter((u) => u.commSum > 0.001)
            .sort((a, b) => b.commSum - a.commSum)
            .slice(0, 5)
            .map((u) => ({
              username: u.username,
              value: parseFloat(u.commSum.toFixed(2)),
            }));

          const gainPct = users
            .filter((u) => u.hasBalance && u.balanceStart > 0)
            .map((u) => ({
              username: u.username,
              value: parseFloat(((u.netSum / u.balanceStart) * 100).toFixed(2)),
            }))
            .sort((a, b) => b.value - a.value)
            .slice(0, 5);

          const biggestWin = users
            .filter((u) => u.maxWin > 0)
            .sort((a, b) => b.maxWin - a.maxWin)
            .slice(0, 5)
            .map((u) => ({
              username: u.username,
              value: parseFloat(u.maxWin.toFixed(2)),
              symbol: u.maxWinSymbol,
            }));

          const mostTrades = users
            .sort((a, b) => b.count - a.count)
            .slice(0, 5)
            .map((u) => ({ username: u.username, value: u.count }));

          // "Lets winners run" award: ratio of avg winning hold time to avg
          // losing hold time. >1 means winners are held longer than losers.
          // Needs at least 3 of each this week, otherwise too noisy to rank.
          const holdRatio = users
            .filter((u) => u.winHoldCount >= 3 && u.lossHoldCount >= 3)
            .map((u) => {
              const avgWinHold = u.winHoldSum / u.winHoldCount;
              const avgLossHold = u.lossHoldSum / u.lossHoldCount;
              return {
                username: u.username,
                value: parseFloat((avgWinHold / avgLossHold).toFixed(2)),
                avg_win_hold_sec: Math.round(avgWinHold),
                avg_loss_hold_sec: Math.round(avgLossHold),
              };
            })
            .sort((a, b) => b.value - a.value)
            .slice(0, 5);

          return new Response(
            JSON.stringify({
              commissions,
              gain_pct: gainPct,
              biggest_win: biggestWin,
              most_trades: mostTrades,
              hold_ratio: holdRatio,
              week_start: weekStart,
            }),
            { headers: corsHeaders },
          );
        } catch (e) {
          return new Response(e.message, { status: 500, headers: corsHeaders });
        }
      }

      // --- COMMUNITY DISCIPLINE LEADERBOARD (weekly) ---
      // A second, profit-blind leaderboard so small accounts have something
      // to compete for too: fewest SL widenings, playbook compliance, winrate.
      if (
        request.method === "GET" &&
        action === "community_discipline_leaderboard"
      ) {
        try {
          const user_id = await authenticateUser(request, env);
          if (!user_id)
            return new Response("Unauthorized", {
              status: 401,
              headers: corsHeaders,
            });

          const now = new Date();
          const day = now.getUTCDay();
          const daysToMonday = day === 0 ? -6 : 1 - day;
          const weekStart = Math.floor(
            Date.UTC(
              now.getUTCFullYear(),
              now.getUTCMonth(),
              now.getUTCDate() + daysToMonday,
            ) / 1000,
          );

          const { results: tradeRows } = await env.DB.prepare(
            "SELECT license_key, net_profit, sl_widened FROM trades WHERE close_time >= ?",
          )
            .bind(weekStart)
            .all();

          const perAccount = {};
          for (const t of tradeRows) {
            if (!perAccount[t.license_key]) {
              perAccount[t.license_key] = { count: 0, wins: 0, widenedSum: 0 };
            }
            const a = perAccount[t.license_key];
            a.count += 1;
            if ((parseFloat(t.net_profit) || 0) > 0) a.wins += 1;
            a.widenedSum += t.sl_widened || 0;
          }

          let checklistRows = [];
          try {
            const res = await env.DB.prepare(
              // CAST both sides to INTEGER: trades.ticket can be stored as
              // REAL (e.g. 123456.0) while trade_checklist_results.ticket is
              // always TEXT ("123456") - a plain `=` or CAST(...AS TEXT) can
              // silently fail to match ("123456.0" !== "123456").
              "SELECT t.license_key AS license_key, tcr.ticket AS ticket, tcr.passed AS passed FROM trade_checklist_results tcr JOIN trades t ON CAST(t.ticket AS INTEGER) = CAST(tcr.ticket AS INTEGER) WHERE t.close_time >= ?",
            )
              .bind(weekStart)
              .all();
            checklistRows = res.results || [];
          } catch (e) {}

          const perAccountChecklist = {};
          for (const r of checklistRows) {
            if (!perAccountChecklist[r.license_key]) {
              perAccountChecklist[r.license_key] = {
                passedSum: 0,
                totalCount: 0,
                tickets: new Set(),
              };
            }
            const c = perAccountChecklist[r.license_key];
            c.passedSum += r.passed ? 1 : 0;
            c.totalCount += 1;
            c.tickets.add(r.ticket);
          }

          const licenseKeys = [
            ...new Set([
              ...Object.keys(perAccount),
              ...Object.keys(perAccountChecklist),
            ]),
          ];

          if (!licenseKeys.length) {
            return new Response(
              JSON.stringify({
                fewest_sl_widened: [],
                playbook_compliance: [],
                best_winrate: [],
                week_start: weekStart,
              }),
              { headers: corsHeaders },
            );
          }

          const userIds = [
            ...new Set(licenseKeys.map((lk) => lk.split(":")[0])),
          ];
          const userMap = {};
          if (userIds.length) {
            const placeholders = userIds.map(() => "?").join(",");
            const uRows = await env.DB
              .prepare(
                `SELECT id, username FROM users WHERE id IN (${placeholders})`,
              )
              .bind(...userIds)
              .all();
            (uRows.results || []).forEach((u) => {
              userMap[u.id] = u.username || "Trader";
            });
          }

          const perUser = {};
          function ensureUser(uid) {
            if (!perUser[uid]) {
              perUser[uid] = {
                username: userMap[uid] || "Trader",
                count: 0,
                wins: 0,
                widenedSum: 0,
                passedSum: 0,
                checklistTotal: 0,
                checklistTickets: new Set(),
              };
            }
            return perUser[uid];
          }

          for (const lk of Object.keys(perAccount)) {
            const uid = lk.split(":")[0];
            const u = ensureUser(uid);
            const a = perAccount[lk];
            u.count += a.count;
            u.wins += a.wins;
            u.widenedSum += a.widenedSum;
          }
          for (const lk of Object.keys(perAccountChecklist)) {
            const uid = lk.split(":")[0];
            const u = ensureUser(uid);
            const c = perAccountChecklist[lk];
            u.passedSum += c.passedSum;
            u.checklistTotal += c.totalCount;
            c.tickets.forEach((tk) => u.checklistTickets.add(tk));
          }

          const users = Object.values(perUser);

          const fewestSlWidened = users
            .filter((u) => u.count >= 5)
            .map((u) => ({
              username: u.username,
              value: parseFloat(((u.widenedSum / u.count) * 100).toFixed(1)),
              widened_count: u.widenedSum,
              trade_count: u.count,
            }))
            .sort((a, b) => a.value - b.value)
            .slice(0, 5);

          const playbookCompliance = users
            .filter((u) => u.checklistTickets.size >= 3)
            .map((u) => ({
              username: u.username,
              value: parseFloat(
                ((u.passedSum / u.checklistTotal) * 100).toFixed(1),
              ),
              graded_trades: u.checklistTickets.size,
            }))
            .sort((a, b) => b.value - a.value)
            .slice(0, 5);

          const bestWinrate = users
            .filter((u) => u.count >= 5)
            .map((u) => ({
              username: u.username,
              value: parseFloat(((u.wins / u.count) * 100).toFixed(1)),
              trade_count: u.count,
            }))
            .sort((a, b) => b.value - a.value)
            .slice(0, 5);

          return new Response(
            JSON.stringify({
              fewest_sl_widened: fewestSlWidened,
              playbook_compliance: playbookCompliance,
              best_winrate: bestWinrate,
              week_start: weekStart,
            }),
            { headers: corsHeaders },
          );
        } catch (e) {
          return new Response(e.message, { status: 500, headers: corsHeaders });
        }
      }

      if (request.method === "POST" && action === "community_comment") {
        try {
          const user_id = await authenticateUser(request, env);
          if (!user_id)
            return new Response("Unauthorized", {
              status: 401,
              headers: corsHeaders,
            });

          let body;
          try {
            body = await request.json();
          } catch (e) {
            return new Response("Invalid JSON", {
              status: 400,
              headers: corsHeaders,
            });
          }

          if (!body.post_id || !body.content) {
            return new Response("Missing post_id or content", {
              status: 400,
              headers: corsHeaders,
            });
          }

          // Check comment limit (max 5)
          const countRes = await env.DB.prepare(
            "SELECT COUNT(*) as count FROM community_comments WHERE post_id = ?",
          )
            .bind(body.post_id)
            .first();

          if (countRes && countRes.count >= 5) {
            return new Response(
              JSON.stringify({ error: "Max 5 comments reached for this post" }),
              { status: 403, headers: corsHeaders },
            );
          }

          let user = await env.DB.prepare(
            "SELECT username FROM users WHERE id = ?",
          )
            .bind(user_id)
            .first();
          let username = user ? user.username : "Unknown";

          const comment_id = crypto.randomUUID();
          const created_at = Math.floor(Date.now() / 1000);

          await env.DB.prepare(
            "INSERT INTO community_comments (id, post_id, user_id, username, content, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
            .bind(
              comment_id,
              body.post_id,
              user_id,
              username,
              body.content,
              created_at,
            )
            .run();

          try {
            const post = await env.DB.prepare(
              "SELECT user_id FROM community_posts WHERE id = ?",
            )
              .bind(body.post_id)
              .first();
            if (post) {
              await createNotification(env, {
                recipient_user_id: post.user_id,
                actor_user_id: user_id,
                type: "comment",
                post_id: body.post_id,
                extra: String(body.content).slice(0, 80),
              });
            }
          } catch (e) {}

          try {
            await notifyMentions(env, {
              content: body.content || "",
              actor_user_id: user_id,
              post_id: body.post_id,
            });
          } catch (e) {}

          return new Response(
            JSON.stringify({ success: true, comment_id, username, created_at }),
            { headers: corsHeaders },
          );
        } catch (e) {
          return new Response(e.message, { status: 500, headers: corsHeaders });
        }
      }

      if (request.method === "POST" && action === "notifications_mark_read") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS notifications (
            id TEXT PRIMARY KEY,
            recipient_user_id TEXT,
            actor_user_id TEXT,
            actor_username TEXT,
            type TEXT,
            post_id TEXT,
            extra TEXT,
            is_read INTEGER DEFAULT 0,
            created_at INTEGER
          )
        `,
        ).run();

        await env.DB.prepare(
          "UPDATE notifications SET is_read = 1 WHERE recipient_user_id = ?",
        )
          .bind(user_id)
          .run();

        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      if (request.method === "POST" && action === "community_delete_post") {
        const user_id = await authenticateUser(request, env);
        if (typeof user_id === "object") return user_id;

        const body = await request.json();
        const post_id = body.post_id;

        if (!post_id)
          return new Response(
            JSON.stringify({ success: false, error: "Missing post_id" }),
            { headers: corsHeaders },
          );

        const postRes = await env.DB.prepare(
          "SELECT user_id FROM community_posts WHERE id = ?",
        )
          .bind(post_id)
          .first();
        if (!postRes || postRes.user_id !== user_id) {
          return new Response(
            JSON.stringify({ success: false, error: "Unauthorized" }),
            { headers: corsHeaders },
          );
        }

        await env.DB.prepare("DELETE FROM community_posts WHERE id = ?")
          .bind(post_id)
          .run();
        await env.DB.prepare("DELETE FROM community_likes WHERE post_id = ?")
          .bind(post_id)
          .run();

        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      // --- AI COACH ARCHIVE ROUTES ---
      if (request.method === "POST" && action === "coach_archive") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }

        const account_id = body.account_id || "default";
        const db_key = `${user_id}:${account_id}`;

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS coach_archives (
            id TEXT PRIMARY KEY,
            license_key TEXT,
            date TEXT,
            analysis_text TEXT,
            created_at INTEGER
          )
        `,
        ).run();

        const id = crypto.randomUUID();
        const created_at = Math.floor(Date.now() / 1000);

        await env.DB.prepare(
          "INSERT INTO coach_archives (id, license_key, date, analysis_text, created_at) VALUES (?, ?, ?, ?, ?)",
        )
          .bind(id, db_key, body.date, body.analysis_text, created_at)
          .run();

        return new Response(JSON.stringify({ success: true, id }), {
          headers: corsHeaders,
        });
      }

      if (request.method === "GET" && action === "coach_archive") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        const account_id = url.searchParams.get("account_id") || "default";
        const db_key = `${user_id}:${account_id}`;

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS coach_archives (
            id TEXT PRIMARY KEY,
            license_key TEXT,
            date TEXT,
            analysis_text TEXT,
            created_at INTEGER
          )
        `,
        ).run();

        const results = await env.DB.prepare(
          "SELECT * FROM coach_archives WHERE license_key = ? ORDER BY created_at DESC",
        )
          .bind(db_key)
          .all();
        return new Response(JSON.stringify(results.results || []), {
          headers: corsHeaders,
        });
      }

      // --- CLOUDFLARE WORKERS AI HELPER (Best Free-Tier Models w/ Fallback) ---
      // Primary: @cf/google/gemma-4-26b-a4b-it (Google Gemma 4 MoE, 256k context,
      // built-in reasoning, top multilingual DE/EN/ES/TR quality, ~$0.10/$0.30 per M tokens
      // -> ~7.5x more Free-Tier calls/day than Llama 3.3 70B).
      // Fallback 1: @cf/openai/gpt-oss-120b (OpenAI 120B MoE reasoning model, Free Tier).
      // Fallback 2: @cf/meta/llama-3.3-70b-instruct-fp8-fast (legacy safety net).
      const AI_FREE_MODEL_CHAIN = [
        {
          id: "@cf/google/gemma-4-26b-a4b-it",
          label: "Gemma 4 26B",
          mode: "chat",
          extra: { chat_template_kwargs: { enable_thinking: false } },
        },
        {
          id: "@cf/openai/gpt-oss-120b",
          label: "GPT-OSS 120B",
          mode: "responses",
          effort: "low",
        },
        {
          id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
          label: "Llama 3.3 70B",
          mode: "chat",
        },
      ];

      function extractWorkersAIText(res) {
        if (!res) return "";
        let raw = "";
        if (typeof res === "string") {
          raw = res;
        } else if (typeof res.response === "string" && res.response.trim()) {
          raw = res.response;
        } else if (typeof res.output_text === "string" && res.output_text.trim()) {
          raw = res.output_text;
        } else if (Array.isArray(res.choices) && res.choices.length > 0) {
          const msg = res.choices[0]?.message;
          if (typeof msg?.content === "string") {
            raw = msg.content;
          } else if (Array.isArray(msg?.content)) {
            raw = msg.content
              .filter(
                (p) => p && (p.type === "text" || typeof p.text === "string"),
              )
              .map((p) => p.text || "")
              .join("\n");
          }
        } else if (Array.isArray(res.output)) {
          const parts = [];
          for (const item of res.output) {
            if (
              item &&
              item.type === "message" &&
              Array.isArray(item.content)
            ) {
              for (const c of item.content) {
                if (
                  c &&
                  (c.type === "output_text" || c.type === "text") &&
                  typeof c.text === "string"
                ) {
                  parts.push(c.text);
                }
              }
            }
          }
          raw = parts.join("\n");
        }
        return raw
          .replace(/<think>[\s\S]*?<\/think>/gi, "")
          .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
          .trim();
      }

      async function runWorkersAI(
        env,
        { systemPrompt, userPrompt, maxTokens = 2400, temperature = 0.35 },
      ) {
        let lastErr = null;
        for (const model of AI_FREE_MODEL_CHAIN) {
          try {
            let aiRes;
            if (model.mode === "responses") {
              aiRes = await env.AI.run(model.id, {
                instructions: systemPrompt,
                input: userPrompt,
                reasoning: { effort: model.effort || "low" },
                max_output_tokens: maxTokens,
              });
            } else {
              aiRes = await env.AI.run(model.id, {
                messages: [
                  { role: "system", content: systemPrompt },
                  { role: "user", content: userPrompt },
                ],
                max_tokens: maxTokens,
                temperature,
                ...(model.extra || {}),
              });
            }
            const text = extractWorkersAIText(aiRes);
            if (text && text.length > 20) {
              return { text, modelId: model.id, modelLabel: model.label };
            }
            lastErr = new Error(
              `Empty response from ${model.id}: ${JSON.stringify(aiRes).slice(0, 200)}`,
            );
          } catch (err) {
            lastErr = err;
          }
        }
        throw lastErr || new Error("All Workers AI models failed.");
      }

      // --- KI COACH ROUTE ---
      if (request.method === "POST" && action === "ai_coach") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }

        const account_id = body.account_id || "default";
        const db_key = `${user_id}:${account_id}`;

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS ai_limits (
            license_key TEXT, 
            date TEXT, 
            analyses_count INTEGER, 
            PRIMARY KEY (license_key, date)
          )
        `,
        ).run();

        const todayStr = new Date().toISOString().split("T")[0];
        const limitRes = await env.DB.prepare(
          "SELECT analyses_count FROM ai_limits WHERE license_key = ? AND date = ?",
        )
          .bind(user_id, todayStr)
          .first(); // Rate limit is per USER, not per account

        let count = limitRes ? limitRes.analyses_count : 0;
        if (count >= 1000) {
          return new Response(
            JSON.stringify({
              error: "Du hast dein Limit von 1000 Analysen erreicht.",
            }),
            { status: 403, headers: corsHeaders },
          );
        }

        // Pull current account balance & active Kill-Switch / Daily Profit Limit settings
        let liveBalance = null;
        try {
          const balRow = await env.DB.prepare(
            "SELECT balance FROM account_balances WHERE license_key = ?",
          )
            .bind(db_key)
            .first();
          if (balRow && balRow.balance !== null && balRow.balance !== undefined) {
            liveBalance = parseFloat(balRow.balance);
          }
        } catch (e) {}

        let riskSettings = {
          kill_switch_active: false,
          max_daily_loss: 0,
          daily_profit_limit_active: false,
          daily_profit_limit: 0,
        };
        try {
          const setRow = await env.DB.prepare(
            "SELECT kill_switch_active, max_daily_loss, daily_profit_limit_active, daily_profit_limit FROM user_settings WHERE license_key = ?",
          )
            .bind(db_key)
            .first();
          if (setRow) {
            riskSettings = {
              kill_switch_active: !!setRow.kill_switch_active,
              max_daily_loss: parseFloat(setRow.max_daily_loss) || 0,
              daily_profit_limit_active: !!setRow.daily_profit_limit_active,
              daily_profit_limit: parseFloat(setRow.daily_profit_limit) || 0,
            };
          }
        } catch (e) {}

        // Pull in recent Mental Journal entries so the coach can connect
        // mindset/mood with what actually happened in the trades.
        let journalContext = "Keine Journal-Einträge vorhanden.";
        try {
          const journalRes = await env.DB.prepare(
            "SELECT date, content, plan_followed, emotional_state, mood FROM journal WHERE license_key = ? ORDER BY date DESC LIMIT 21",
          )
            .bind(db_key)
            .all();
          const entries = journalRes.results || [];
          if (entries.length > 0) {
            journalContext = entries
              .map((e) => {
                const parts = [`Datum: ${e.date}`];
                if (e.mood) parts.push(`Stimmung: ${e.mood}`);
                if (e.emotional_state !== null && e.emotional_state !== undefined)
                  parts.push(`Emotionaler Zustand (1-5): ${e.emotional_state}`);
                if (e.plan_followed !== null && e.plan_followed !== undefined)
                  parts.push(`Plan befolgt: ${e.plan_followed ? "Ja" : "Nein"}`);
                if (e.content) parts.push(`Notiz: "${e.content}"`);
                return parts.join(", ");
              })
              .join("\n");
          }
        } catch (e) {}

        // Build compact, high-signal trade context (prefer pre-curated sample_trades
        // from frontend; gracefully fall back to compact slice of raw trades).
        let sampleTradesPayload = null;
        if (body.sample_trades && typeof body.sample_trades === "object") {
          sampleTradesPayload = body.sample_trades;
        } else if (
          body.trades &&
          Array.isArray(body.trades) &&
          body.trades.length > 0
        ) {
          sampleTradesPayload = body.trades.slice(0, 40);
        } else {
          const tradesRes = await env.DB.prepare(
            "SELECT symbol, side, volume, net_profit, open_time, close_time, sl_widened, comment FROM trades WHERE license_key = ? ORDER BY close_time DESC LIMIT 40",
          )
            .bind(db_key)
            .all();
          sampleTradesPayload = tradesRes.results || [];
        }

        const langCode = ["de", "en", "es", "tr"].includes(body.language)
          ? body.language
          : "de";
        const langMap = {
          de: "Deutsch",
          en: "English",
          es: "Español",
          tr: "Türkçe",
        };
        const promptLang = langMap[langCode];

        const headingsByLang = {
          de: {
            answer: "### 💡 Antwort auf deine Frage",
            diagnosis: "### 🎯 Diagnose & Score",
            leaks: "### 🚨 Größte Geld-Lecks (Sofort stoppen)",
            edge: "### ✅ Deine echte Edge (Ausbauen)",
            psych: "### 🧠 Profil- & Psychologie-Check",
            action: "### 🛡️ Konkreter Kill-Switch & Aktionsplan",
          },
          en: {
            answer: "### 💡 Answer to Your Question",
            diagnosis: "### 🎯 Diagnosis & Score",
            leaks: "### 🚨 Biggest Money Leaks (Stop Immediately)",
            edge: "### ✅ Your Real Edge (Scale Up)",
            psych: "### 🧠 Profile & Psychology Check",
            action: "### 🛡️ Concrete Kill-Switch & Action Plan",
          },
          es: {
            answer: "### 💡 Respuesta a tu Pregunta",
            diagnosis: "### 🎯 Diagnóstico y Puntuación",
            leaks: "### 🚨 Mayores Fugas de Dinero (Detener Ya)",
            edge: "### ✅ Tu Ventaja Real (Potenciar)",
            psych: "### 🧠 Perfil y Psicología",
            action: "### 🛡️ Kill-Switch Concreto y Plan de Acción",
          },
          tr: {
            answer: "### 💡 Soruna Doğrudan Yanıt",
            diagnosis: "### 🎯 Teşhis ve Skor",
            leaks: "### 🚨 En Büyük Para Kaçakları (Hemen Durdur)",
            edge: "### ✅ Gerçek Avantajın (Büyüt)",
            psych: "### 🧠 Profil ve Psikoloji Kontrolü",
            action: "### 🛡️ Somut Kill-Switch ve Aksiyon Planı",
          },
        };
        const h = headingsByLang[langCode];

        const customQuestion =
          typeof body.custom_prompt === "string"
            ? body.custom_prompt.trim().slice(0, 600)
            : "";
        const focusMode =
          typeof body.focus_mode === "string" ? body.focus_mode.trim() : "";

        const focusInstructions = {
          risk: "SCHWERPUNKT: Risiko-Management, Positionsgrößen, Drawdown, Avg Win vs Avg Loss, Kommissionen und konkrete Kill-Switch-/Profit-Lock-Zahlen.",
          psychology:
            "SCHWERPUNKT: Trading-Psychologie, Tilt/Revenge-Trades, SL-Verschiebungen (Hoffnungstrading), #Tags/Regelbrüche, Overtrading-Tage und Mental-Journal-Korrelation.",
          edge: "SCHWERPUNKT: Statistische Edge — profitabelste vs. verlustreichste Symbole, Long vs. Short, Strategien & Playbook-Treue, Haltezeiten, Wochentage und Uhrzeiten/Sessions.",
        };
        const focusNote = focusInstructions[focusMode] || "";

        const systemPrompt = `Du bist ein kompromissloser, datengetriebener Prop-Firm Performance-Coach und Trading-Psychologe (wie ein Senior Risk Manager bei einer Top-Handelsfirma).
Deine Aufgabe: Liefere ein glasklares, messerscharfes, sofort umsetzbares Trading-Audit basierend AUSSCHLIESSLICH auf den übergebenen echten Zahlen.

SPRACHE (EXTREM WICHTIG):
- Antworte AUSSCHLIESSLICH auf ${promptLang}. Jedes einzelne Wort, jede Überschrift und jeder Bulletpoint muss auf ${promptLang} sein.
- Sprich den Trader immer direkt und persönlich in der Du-Form an.

VERBOTEN (STRICT):
- KEINE Floskeln, KEINE Begrüßung, KEINE Einleitung ("Ich analysiere nun...", "Deine Daten zeigen..."). Starte direkt mit der ersten ###-Überschrift!
- KEINE leeren Allgemeinplätze ("arbeite an deiner Disziplin", "kontrolliere deine Emotionen", "verbessere dein Risikomanagement") OHNE konkrete Euro-/Dollar-Beträge, Prozentwerte, Symbole, Uhrzeiten, Strategien oder #Tags aus den Daten!
- Erfinde KEINE Zahlen. Nutze ausschließlich die vorliegenden Metriken und die angegebene Kontowährung. Nenne keine rohen Unix-Timestamps.

PFLICHT-STRUKTUR (Markdown mit exakt diesen ### Überschriften):
${customQuestion ? `${h.answer}\nBeantworte zuerst direkt, präzise und datengestützt die konkrete Frage des Traders (2-4 Sätze mit echten Zahlen aus seinen Trades).\n\n` : ""}${h.diagnosis}
2 prägnante Sätze mit dem gnadenlos ehrlichen Kernbefund (Netto-Ergebnis, Profit Faktor, Winrate, Ø Gewinn vs. Ø Verlust bzw. R:R, Kommissions-Belastung falls relevant) + ein ehrlicher **Edge & Disziplin Score: X/10**.

${h.leaks}
2 bis maximal 3 knallharte Bulletpoints ("- **...**: ...") zu den teuersten Verlustquellen mit konkreten Beträgen:
- Nenne konkret: SL-Verschiebungen (Anzahl & Geldverlust), Revenge-Trades (<15 Min nach Verlust, Anzahl & Verlust), Overtrading-Tage (max Trades/Tag), Kommissions-Fresser, Verlust-Symbole, schlechte Uhrzeiten/Wochentage, verlustreiche Strategien oder teure Fehler-#Tags (z.B. #regelbruch).

${h.edge}
1 bis 2 konkrete Bulletpoints ("- **...**: ...") darüber, WO der Trader wirklich Geld verdient (stärkste Richtung Long/Short, bestes Symbol, profitabelste Strategie/Playbook-Treue, beste Handelszeiten/Wochentage, optimale Haltezeit oder Tage mit ruhiger Stimmung).

${h.psych}
2-3 Sätze:
1. **Profil-Realitätscheck**: Passt das angegebene Trader-Profil (Style, Risk, Sessions) zum tatsächlichen Verhalten? (z.B. "Day Trader" angegeben, aber Haltezeit 2-3 Min & 40+ Trades/Tag = faktisch aggressives Scalping!).
2. **Mental Journal & Muster**: Falls Journal-Einträge vorhanden sind, verbinde konkret Stimmung/Plan-Treue mit den Ergebnissen. Falls keine Journal-Einträge vorhanden sind, weise kurz auf den blinden Fleck hin, ohne es aufzublähen.

${h.action}
- **Empfohlener Kill-Switch (Daily Loss Limit):** Nenne EINE konkrete Zahl in der Kontowährung (realistisch abgeleitet aus Ø Verlust, aktuellem Kontostand & Drawdown) und vergleiche sie mit dem aktuell eingestellten Kill-Switch des Traders (aktiv/inaktiv & Limit).
- **Empfohlenes Tagesgewinn-Ziel (Profit-Lock):** Nenne EINE konkrete Zahl in der Kontowährung, um Gewinntage abzusichern.
- **3 konkrete Regeln für die nächste Session:** Nummerierte Liste (1., 2., 3.) — messbar, sofort ab dem nächsten Trade umsetzbar (z.B. Uhrzeit-Sperre, Max-Trades-Deckel, harter SL ohne Verschieben).

${focusNote}
LÄNGE: Kompakt, extrem dicht und in 30 Sekunden scanbar (~240-360 Wörter insgesamt). Fettgedruckte Schlüsselzahlen (**+€43.64**, **-€18.50**, **PF 0.95**) für maximale Lesbarkeit.`;

        const userPayload = {
          timeframe: body.timeframe || "unknown",
          trader_profile: {
            style: body.style || "Unknown",
            sessions: body.session || "Any",
            risk_tolerance: body.risk || "Unknown",
          },
          live_account_balance: liveBalance,
          current_risk_settings: riskSettings,
          aggregated_stats: body.stats || {},
          mental_journal_recent: journalContext,
          notable_trades: sampleTradesPayload,
        };
        if (customQuestion) {
          userPayload.trader_question = customQuestion;
        }

        if (!env.AI)
          return new Response(
            JSON.stringify({ error: "Cloudflare AI Binding fehlt." }),
            { status: 500, headers: corsHeaders },
          );

        let aiResult;
        try {
          aiResult = await runWorkersAI(env, {
            systemPrompt,
            userPrompt: JSON.stringify(userPayload),
            maxTokens: 2400,
            temperature: 0.35,
          });
        } catch (err) {
          return new Response(
            JSON.stringify({ error: "Cloudflare AI Fehler: " + err.message }),
            { status: 500, headers: corsHeaders },
          );
        }

        const text =
          aiResult.text || "Ich konnte keine Analyse erstellen.";

        if (count === 0) {
          await env.DB.prepare(
            "INSERT INTO ai_limits (license_key, date, analyses_count) VALUES (?, ?, 1)",
          )
            .bind(user_id, todayStr)
            .run();
        } else {
          await env.DB.prepare(
            "UPDATE ai_limits SET analyses_count = analyses_count + 1 WHERE license_key = ? AND date = ?",
          )
            .bind(user_id, todayStr)
            .run();
        }

        return new Response(
          JSON.stringify({
            analysis: text,
            limitLeft: 999 - count,
            model: aiResult.modelId,
            modelLabel: aiResult.modelLabel,
          }),
          { headers: corsHeaders },
        );
      }

      // --- WEEKLY AI REPORT (auto-generated recap, cached per calendar week) ---
      if (
        (request.method === "GET" || request.method === "POST") &&
        action === "weekly_report"
      ) {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body = {};
        if (request.method === "POST") {
          try {
            body = await request.json();
          } catch (e) {
            body = {};
          }
        }

        const account_id =
          body.account_id || url.searchParams.get("account_id") || "default";
        const db_key = `${user_id}:${account_id}`;
        const language =
          body.language || url.searchParams.get("language") || "de";
        const langMap = {
          de: "Deutsch",
          en: "English",
          es: "Español",
          tr: "Türkçe",
        };
        const promptLang = langMap[language] || "Deutsch";

        await env.DB.prepare(
          `CREATE TABLE IF NOT EXISTS weekly_reports (
            license_key TEXT,
            week_key TEXT,
            report_text TEXT,
            trade_count INTEGER,
            generated_at INTEGER,
            regen_count INTEGER DEFAULT 0,
            PRIMARY KEY (license_key, week_key)
          )`,
        ).run();
        try {
          await env.DB.prepare(
            "ALTER TABLE weekly_reports ADD COLUMN language TEXT",
          ).run();
        } catch (e) {}

        // Monday 00:00:00 of the current week, in the *broker's own* server
        // time rather than the Worker's true-UTC clock - trades.close_time
        // is the broker's server wall-clock value sent as-is by the EA, so
        // comparing it against a true-UTC week boundary can disagree with
        // what the trader's own MT5 would call "this week" by however many
        // hours separate the broker's server from UTC. account_balances
        // carries the last server_time this specific account reported, so
        // this stays correct per-account without needing to know every
        // broker's offset in general (which the multi-user leaderboards
        // can't do, since they span accounts on different brokers/servers).
        let serverTimeSec = null;
        try {
          const stRow = await env.DB.prepare(
            "SELECT server_time FROM account_balances WHERE license_key = ?",
          )
            .bind(db_key)
            .first();
          if (stRow && stRow.server_time) serverTimeSec = stRow.server_time;
        } catch (e) {}
        const now = serverTimeSec
          ? new Date(serverTimeSec * 1000)
          : new Date();
        const dayOfWeek = now.getUTCDay(); // 0 = Sunday
        const diffToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
        const monday = new Date(
          Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate() - diffToMonday,
          ),
        );
        const nextMonday = new Date(
          monday.getTime() + 7 * 24 * 60 * 60 * 1000,
        );
        const weekKey = monday.toISOString().split("T")[0];
        const weekStartSec = Math.floor(monday.getTime() / 1000);
        const weekEndSec = Math.floor(nextMonday.getTime() / 1000);

        const forceRegen = request.method === "POST" && body.force === true;

        const existing = await env.DB.prepare(
          "SELECT * FROM weekly_reports WHERE license_key = ? AND week_key = ?",
        )
          .bind(db_key, weekKey)
          .first();

        // A cached report written in another language (or written before we
        // tracked language at all) doesn't count as a valid cache hit - it
        // needs a fresh generation in the requested language, but that
        // shouldn't burn one of the user's manual "regenerate" credits.
        const languageMismatch = !!(
          existing &&
          existing.language &&
          existing.language !== language
        );
        const legacyNoLanguage = !!(existing && !existing.language);
        const needsLanguageRegen = languageMismatch || legacyNoLanguage;

        if (existing && !forceRegen && !needsLanguageRegen) {
          return new Response(
            JSON.stringify({
              report: existing.report_text,
              week_key: weekKey,
              trade_count: existing.trade_count,
              generated_at: existing.generated_at,
              cached: true,
              regen_left: Math.max(0, 3 - (existing.regen_count || 0)),
            }),
            { headers: corsHeaders },
          );
        }

        if (
          forceRegen &&
          !needsLanguageRegen &&
          existing &&
          (existing.regen_count || 0) >= 3
        ) {
          return new Response(
            JSON.stringify({
              error: "Regenerierungs-Limit für diese Woche erreicht.",
            }),
            { status: 403, headers: corsHeaders },
          );
        }

        const tradesRes = await env.DB.prepare(
          "SELECT * FROM trades WHERE license_key = ? AND close_time >= ? AND close_time < ? ORDER BY close_time ASC",
        )
          .bind(db_key, weekStartSec, weekEndSec)
          .all();
        const weekTrades = tradesRes.results || [];

        if (weekTrades.length < 3) {
          return new Response(
            JSON.stringify({
              report: null,
              reason: "not_enough_trades",
              trade_count: weekTrades.length,
              week_key: weekKey,
            }),
            { headers: corsHeaders },
          );
        }

        // Aggregate rich stats for the weekly briefing
        const weekdayNames = [
          "Sonntag",
          "Montag",
          "Dienstag",
          "Mittwoch",
          "Donnerstag",
          "Freitag",
          "Samstag",
        ];
        const byWeekday = {};
        const byHour = {};
        const bySymbol = {};
        let wins = 0;
        let losses = 0;
        let grossProfit = 0;
        let grossLoss = 0;
        let totalCommissions = 0;
        let slWidenedCount = 0;
        let slWidenedPnL = 0;
        let revengeCount = 0;
        let revengePnL = 0;
        let longNet = 0;
        let shortNet = 0;
        let accCurrency = "USD";

        for (let idx = 0; idx < weekTrades.length; idx++) {
          const t = weekTrades[idx];
          const netP = parseFloat(t.net_profit) || 0;
          let grossP = netP;
          const sideStr = t.side || "";
          if (sideStr.includes("_")) {
            const parts = sideStr.split("_");
            if (parts[1]) accCurrency = parts[1];
            if (parts.length > 2 && !isNaN(parseFloat(parts[2]))) {
              grossP = parseFloat(parts[2]);
            }
          }
          totalCommissions += netP - grossP;

          if (netP > 0) {
            wins++;
            grossProfit += netP;
          } else {
            losses++;
            grossLoss += Math.abs(netP);
          }

          if (sideStr.startsWith("Buy")) longNet += netP;
          else if (sideStr.startsWith("Sell")) shortNet += netP;

          if (t.sl_widened) {
            slWidenedCount++;
            slWidenedPnL += netP;
          }

          if (idx > 0) {
            const prev = weekTrades[idx - 1];
            const prevNet = parseFloat(prev.net_profit) || 0;
            if (prevNet < 0 && (t.open_time || 0) - (prev.close_time || 0) < 900) {
              revengeCount++;
              revengePnL += netP;
            }
          }

          const sym = t.symbol || "Unknown";
          if (!bySymbol[sym]) bySymbol[sym] = { count: 0, net: 0 };
          bySymbol[sym].count++;
          bySymbol[sym].net += netP;

          const d = new Date(t.close_time * 1000);
          const wd = weekdayNames[d.getUTCDay()];
          const hr = d.getUTCHours();
          byWeekday[wd] = (byWeekday[wd] || 0) + netP;
          byHour[hr] = (byHour[hr] || 0) + netP;
        }

        const sortedWeekdays = Object.entries(byWeekday).sort(
          (a, b) => b[1] - a[1],
        );
        const sortedHours = Object.entries(byHour).sort(
          (a, b) => b[1] - a[1],
        );
        const sortedSymbols = Object.entries(bySymbol).sort(
          (a, b) => b[1].net - a[1].net,
        );
        const profitFactor =
          grossLoss > 0 ? (grossProfit / grossLoss).toFixed(2) : grossProfit > 0 ? "∞" : "0.00";

        const statsSummary = {
          zeitraum: `${weekKey} bis ${nextMonday.toISOString().split("T")[0]}`,
          waehrung: accCurrency,
          anzahl_trades: weekTrades.length,
          winrate: ((wins / weekTrades.length) * 100).toFixed(1) + "%",
          profit_factor: profitFactor,
          netto_ergebnis: (grossProfit - grossLoss).toFixed(2),
          kommissionen: totalCommissions.toFixed(2),
          avg_win: wins > 0 ? (grossProfit / wins).toFixed(2) : "0.00",
          avg_loss: losses > 0 ? (-grossLoss / losses).toFixed(2) : "0.00",
          long_net: longNet.toFixed(2),
          short_net: shortNet.toFixed(2),
          bestes_symbol: sortedSymbols[0]
            ? `${sortedSymbols[0][0]} (${sortedSymbols[0][1].net.toFixed(2)})`
            : "-",
          schlechtestes_symbol: sortedSymbols[sortedSymbols.length - 1]
            ? `${sortedSymbols[sortedSymbols.length - 1][0]} (${sortedSymbols[sortedSymbols.length - 1][1].net.toFixed(2)})`
            : "-",
          bester_wochentag: sortedWeekdays[0]
            ? `${sortedWeekdays[0][0]} (${sortedWeekdays[0][1].toFixed(2)})`
            : "-",
          schlechtester_wochentag: sortedWeekdays[sortedWeekdays.length - 1]
            ? `${sortedWeekdays[sortedWeekdays.length - 1][0]} (${sortedWeekdays[sortedWeekdays.length - 1][1].toFixed(2)})`
            : "-",
          beste_uhrzeit: sortedHours[0] ? sortedHours[0][0] + ":00" : "-",
          schlechteste_uhrzeit: sortedHours[sortedHours.length - 1]
            ? sortedHours[sortedHours.length - 1][0] + ":00"
            : "-",
          sl_verschoben_anzahl: slWidenedCount,
          sl_verschoben_pnl: slWidenedPnL.toFixed(2),
          revenge_trades_anzahl: revengeCount,
          revenge_trades_pnl: revengePnL.toFixed(2),
        };

        const prompt = `SPRACHE / LANGUAGE / IDIOMA / DİL: Antworte ausschließlich auf ${promptLang}. Deine GESAMTE Antwort muss auf ${promptLang} sein - unabhängig davon, in welcher Sprache die folgenden Anweisungen und Daten formuliert sind.

Du bist ein direkter, datengetriebener Trading-Mentor und schreibst ein prägnantes Wochen-Briefing.
Statistiken der Handelswoche: ${JSON.stringify(statsSummary)}
WICHTIGE REGELN:
1. Sprich den Trader IMMER direkt mit "Du" an. KEINE Begrüßung, KEINE Einleitung.
2. Nenne konkrete Zahlen mit Währung, Symbolen, Wochentagen/Uhrzeiten (fett markiert mit **...**). Keine rohen Zeitstempel.
3. Wenn sl_verschoben_anzahl > 0 oder revenge_trades_anzahl > 0 ist, benenne die konkreten Kosten dieses Disziplinbruchs klar.
4. Strukturiere die Antwort kompakt als 3 kurze, messerscharfe Bulletpoints ("- **...**: ..."):
   - **Wochen-Fazit** (Ergebnis, Winrate, Profit Faktor, R:R / Kommissionen)
   - **Größte Stärke & größtes Leck** (konkretes Symbol, Richtung, Tag/Uhrzeit oder Disziplin-Faktor)
   - **Fokus-Regel für die neue Woche** (EINE sofort umsetzbare, messbare Regel)
5. Maximal 90-120 Wörter insgesamt. Kein Blabla!
6. SPRACHE EXTREM WICHTIG: Antworte NUR auf ${promptLang}!`;

        if (!env.AI)
          return new Response(
            JSON.stringify({ error: "Cloudflare AI Binding fehlt." }),
            { status: 500, headers: corsHeaders },
          );

        const userTriggerMap = {
          de: "Schreibe jetzt meinen Wochenrückblick auf Deutsch.",
          en: "Now write my weekly recap in English.",
          es: "Ahora escribe mi resumen semanal en español.",
          tr: "Şimdi haftalık özetimi Türkçe yaz.",
        };
        const userTrigger = userTriggerMap[language] || userTriggerMap.de;

        let weeklyAiResult;
        try {
          weeklyAiResult = await runWorkersAI(env, {
            systemPrompt: prompt,
            userPrompt: userTrigger,
            maxTokens: 1200,
            temperature: 0.35,
          });
        } catch (err) {
          return new Response(
            JSON.stringify({ error: "Cloudflare AI Fehler: " + err.message }),
            { status: 500, headers: corsHeaders },
          );
        }

        const reportText = weeklyAiResult.text || null;
        const generatedAt = Math.floor(Date.now() / 1000);
        const newRegenCount =
          forceRegen && !needsLanguageRegen && existing
            ? (existing.regen_count || 0) + 1
            : existing
              ? existing.regen_count || 0
              : 0;

        await env.DB.prepare(
          "INSERT INTO weekly_reports (license_key, week_key, report_text, trade_count, generated_at, regen_count, language) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(license_key, week_key) DO UPDATE SET report_text=excluded.report_text, trade_count=excluded.trade_count, generated_at=excluded.generated_at, regen_count=excluded.regen_count, language=excluded.language",
        )
          .bind(
            db_key,
            weekKey,
            reportText,
            weekTrades.length,
            generatedAt,
            newRegenCount,
            language,
          )
          .run();

        return new Response(
          JSON.stringify({
            report: reportText,
            week_key: weekKey,
            trade_count: weekTrades.length,
            generated_at: generatedAt,
            cached: false,
            regen_left: Math.max(0, 3 - newRegenCount),
          }),
          { headers: corsHeaders },
        );
      }

      // --- MT5 EA SYNC ROUTE ---
      if (request.method === "POST" && (!action || action === "trades")) {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }

        if (!body || !body.trades || !Array.isArray(body.trades)) {
          return new Response("Invalid request: Expected 'trades' array", {
            status: 400,
            headers: corsHeaders,
          });
        }

        const account_id = body.account_id || "default";
        const db_key = `${user_id}:${account_id}`;

        // Auto-link account
        await env.DB.prepare(
          "INSERT INTO user_accounts (user_id, license_key, alias) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        )
          .bind(user_id, account_id, account_id)
          .run();

        // Save current balance if provided
        if (body.current_balance !== undefined) {
          await env.DB.prepare(
            "CREATE TABLE IF NOT EXISTS account_balances (license_key TEXT PRIMARY KEY, balance REAL)",
          ).run();
          await env.DB.prepare(
            "INSERT INTO account_balances (license_key, balance) VALUES (?, ?) ON CONFLICT(license_key) DO UPDATE SET balance=excluded.balance",
          )
            .bind(db_key, parseFloat(body.current_balance))
            .run();
        }

        // Save the broker's own current server time (same convention as
        // every close_time/open_time value) so the dashboard can compute
        // Today/This Week boundaries against the server's clock instead of
        // the viewer's browser clock - those can differ by hours depending
        // on where the broker's server actually is.
        if (body.server_time !== undefined) {
          try {
            await env.DB.prepare(
              "ALTER TABLE account_balances ADD COLUMN server_time INTEGER",
            ).run();
          } catch (e) {}
          await env.DB.prepare(
            "CREATE TABLE IF NOT EXISTS account_balances (license_key TEXT PRIMARY KEY, balance REAL)",
          ).run();
          await env.DB.prepare(
            "INSERT INTO account_balances (license_key, server_time) VALUES (?, ?) ON CONFLICT(license_key) DO UPDATE SET server_time=excluded.server_time",
          )
            .bind(db_key, parseInt(body.server_time))
            .run();
        }

        try {
          await env.DB.prepare(
            "ALTER TABLE trades ADD COLUMN sl_widened INTEGER DEFAULT 0",
          ).run();
        } catch (e) {}

        try {
          await env.DB.prepare(
            "ALTER TABLE trades ADD COLUMN comment TEXT DEFAULT ''",
          ).run();
        } catch (e) {}

        const stmt = env.DB.prepare(
          "INSERT INTO trades (ticket, license_key, symbol, side, volume, net_profit, open_time, close_time, sl_widened, comment) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(ticket) DO UPDATE SET net_profit=excluded.net_profit, license_key=excluded.license_key, side=CASE WHEN excluded.side NOT LIKE 'Unknown%' AND length(excluded.side) - length(replace(excluded.side, '_', '')) >= 3 AND substr(excluded.side, -5) != '_0.00' THEN excluded.side ELSE trades.side END, sl_widened=MAX(COALESCE(trades.sl_widened, 0), COALESCE(excluded.sl_widened, 0)), comment=CASE WHEN excluded.comment != '' THEN excluded.comment ELSE trades.comment END",
        );
        const batch = [];
        for (const t of body.trades) {
          const normTicket = String(t.ticket).split(".")[0];
          batch.push(
            stmt.bind(
              normTicket,
              db_key,
              t.symbol,
              t.side,
              t.volume,
              t.net_profit,
              t.open_time,
              t.close_time,
              t.sl_widened || 0,
              t.comment || "",
            ),
          );
        }

        if (batch.length > 0) {
          await env.DB.batch(batch);
        }

        // Auto-assign a strategy based on the trade's #hashtag comment,
        // matched against this user's strategy definitions by normalized
        // name (lowercased, non-alphanumeric stripped) - so "#M30Pullback"
        // matches a strategy named "M30 Pullback" without any hardcoded
        // mapping. ON CONFLICT DO NOTHING so a manual "+Assign" choice is
        // never silently overwritten by a later resync.
        const taggedTrades = body.trades.filter(
          (t) => t.comment && String(t.comment).trim() !== "",
        );
        if (taggedTrades.length > 0) {
          const { results: strategies } = await env.DB.prepare(
            "SELECT id, name FROM strategy_definitions WHERE user_id = ?",
          )
            .bind(user_id)
            .all();

          if (strategies && strategies.length > 0) {
            const normalize = (s) =>
              (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
            const stratByNorm = {};
            strategies.forEach((s) => {
              stratByNorm[normalize(s.name)] = s.id;
            });

            await env.DB.prepare(
              `
              CREATE TABLE IF NOT EXISTS trade_strategies (
                license_key TEXT, ticket TEXT, strategy_id TEXT, PRIMARY KEY (license_key, ticket)
              )
            `,
            ).run();

            const matchStmt = env.DB.prepare(
              "INSERT INTO trade_strategies (license_key, ticket, strategy_id) VALUES (?, ?, ?) ON CONFLICT(license_key, ticket) DO NOTHING",
            );
            const matchBatch = [];
            for (const t of taggedTrades) {
              const tokens = String(t.comment).split(/\s+/).filter(Boolean);
              let strategyId = null;
              for (const tok of tokens) {
                const norm = normalize(tok);
                if (stratByNorm[norm]) {
                  strategyId = stratByNorm[norm];
                  break;
                }
              }
              if (strategyId) {
                matchBatch.push(matchStmt.bind(db_key, String(t.ticket), strategyId));
              }
            }
            if (matchBatch.length > 0) await env.DB.batch(matchBatch);
          }

          // Pre-fill the Tag/Note field from the MT5 comment too (e.g. an
          // Autopilot EA stamping "#Autopilot #M30Pullback" on the position).
          // ON CONFLICT DO NOTHING - this only fills the note in the first
          // time it's ever synced; once a note row exists (even one the
          // user cleared back to empty), a resync never overwrites it.
          await env.DB.prepare(
            `
            CREATE TABLE IF NOT EXISTS trade_notes (
              license_key TEXT, ticket TEXT, note TEXT, PRIMARY KEY (license_key, ticket)
            )
          `,
          ).run();
          const noteStmt = env.DB.prepare(
            "INSERT INTO trade_notes (license_key, ticket, note) VALUES (?, ?, ?) ON CONFLICT(license_key, ticket) DO NOTHING",
          );
          const noteBatch = taggedTrades.map((t) =>
            noteStmt.bind(db_key, String(t.ticket), String(t.comment).trim()),
          );
          if (noteBatch.length > 0) await env.DB.batch(noteBatch);
        }

        return new Response(
          JSON.stringify({ success: true, inserted: batch.length }),
          { headers: corsHeaders },
        );
      }

      // --- SETTINGS ROUTE (POST) ---
      if (request.method === "POST" && action === "settings") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }

        const account_id =
          body.account_id || url.searchParams.get("account_id") || "default";
        const db_key = `${user_id}:${account_id}`;

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS user_settings (
            license_key TEXT PRIMARY KEY,
            kill_switch_active INTEGER DEFAULT 0,
            max_daily_loss REAL DEFAULT 0,
            daily_profit_limit_active INTEGER DEFAULT 0,
            daily_profit_limit REAL DEFAULT 0
          )
        `,
        ).run();

        try {
          await env.DB.prepare("ALTER TABLE user_settings ADD COLUMN daily_profit_limit_active INTEGER DEFAULT 0").run();
        } catch (e) {}
        try {
          await env.DB.prepare("ALTER TABLE user_settings ADD COLUMN daily_profit_limit REAL DEFAULT 0").run();
        } catch (e) {}

        await env.DB.prepare(
          `
          INSERT INTO user_settings (license_key, kill_switch_active, max_daily_loss, daily_profit_limit_active, daily_profit_limit)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(license_key) DO UPDATE SET
            kill_switch_active=excluded.kill_switch_active,
            max_daily_loss=excluded.max_daily_loss,
            daily_profit_limit_active=excluded.daily_profit_limit_active,
            daily_profit_limit=excluded.daily_profit_limit
        `,
        )
          .bind(
            db_key,
            body.kill_switch_active ? 1 : 0,
            body.max_daily_loss || 0,
            body.daily_profit_limit_active ? 1 : 0,
            body.daily_profit_limit || 0,
          )
          .run();

        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      // --- JOURNAL ROUTE (POST) ---
      if (request.method === "POST" && action === "journal") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }

        const account_id =
          body.account_id || url.searchParams.get("account_id") || "default";
        const db_key = `${user_id}:${account_id}`;

        const dateStr = body.date || new Date().toISOString().split("T")[0];

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS journal (
            license_key TEXT, date TEXT, content TEXT,
            plan_followed INTEGER, emotional_state INTEGER, mood TEXT,
            PRIMARY KEY (license_key, date)
          )
        `,
        ).run();
        try {
          await env.DB.prepare(
            "ALTER TABLE journal ADD COLUMN plan_followed INTEGER",
          ).run();
        } catch (e) {}
        try {
          await env.DB.prepare(
            "ALTER TABLE journal ADD COLUMN emotional_state INTEGER",
          ).run();
        } catch (e) {}
        try {
          await env.DB.prepare("ALTER TABLE journal ADD COLUMN mood TEXT").run();
        } catch (e) {}

        // Careful: the "No" button sends the STRING "0", which is truthy in
        // JS - a plain `body.plan_followed ? 1 : 0` would wrongly save it as 1.
        const planFollowed =
          body.plan_followed === null ||
          body.plan_followed === undefined ||
          body.plan_followed === ""
            ? null
            : body.plan_followed === "0" ||
                body.plan_followed === 0 ||
                body.plan_followed === false
              ? 0
              : 1;
        const emotionalState =
          body.emotional_state === null || body.emotional_state === undefined
            ? null
            : parseInt(body.emotional_state);
        const mood = body.mood || null;

        await env.DB.prepare(
          `
          INSERT INTO journal (license_key, date, content, plan_followed, emotional_state, mood)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(license_key, date) DO UPDATE SET
            content=excluded.content,
            plan_followed=excluded.plan_followed,
            emotional_state=excluded.emotional_state,
            mood=excluded.mood
        `,
        )
          .bind(db_key, dateStr, body.content || "", planFollowed, emotionalState, mood)
          .run();

        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      // --- TRADE NOTES ROUTE (POST) ---
      if (request.method === "POST" && action === "notes") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }

        const account_id =
          body.account_id || url.searchParams.get("account_id") || "default";
        const db_key = `${user_id}:${account_id}`;

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS trade_notes (
            license_key TEXT, ticket TEXT, note TEXT, PRIMARY KEY (license_key, ticket)
          )
        `,
        ).run();

        await env.DB.prepare(
          `
          INSERT INTO trade_notes (license_key, ticket, note)
          VALUES (?, ?, ?)
          ON CONFLICT(license_key, ticket) DO UPDATE SET note=excluded.note
        `,
        )
          .bind(db_key, String(body.ticket), body.note || "")
          .run();

        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      // --- TRADE IMAGES ROUTE (POST) ---
      if (request.method === "POST" && action === "images") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }

        const account_id =
          body.account_id || url.searchParams.get("account_id") || "default";
        const db_key = `${user_id}:${account_id}`;

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS trade_images (
            license_key TEXT, ticket TEXT, img_before TEXT, img_after TEXT, PRIMARY KEY (license_key, ticket)
          )
        `,
        ).run();

        await env.DB.prepare(
          `
          INSERT INTO trade_images (license_key, ticket, img_before, img_after)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(license_key, ticket) DO UPDATE SET img_before=excluded.img_before, img_after=excluded.img_after
        `,
        )
          .bind(
            db_key,
            String(body.ticket),
            body.img_before || "",
            body.img_after || "",
          )
          .run();

        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      // --- STRATEGY DEFINITIONS ROUTE (POST) ---
      if (request.method === "POST" && action === "strategies") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS strategy_definitions (
            id TEXT, user_id TEXT, name TEXT, description TEXT,
            PRIMARY KEY (id, user_id)
          )
        `,
        ).run();
        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS strategy_checklist_items (
            id TEXT PRIMARY KEY, strategy_id TEXT, user_id TEXT, text TEXT, item_order INTEGER
          )
        `,
        ).run();

        if (body.delete_id) {
          await env.DB.prepare(
            "DELETE FROM strategy_definitions WHERE id = ? AND user_id = ?",
          )
            .bind(body.delete_id, user_id)
            .run();
          await env.DB.prepare(
            "DELETE FROM strategy_checklist_items WHERE strategy_id = ? AND user_id = ?",
          )
            .bind(body.delete_id, user_id)
            .run();
          return new Response(JSON.stringify({ success: true }), {
            headers: corsHeaders,
          });
        }

        const id = body.id || crypto.randomUUID();
        await env.DB.prepare(
          `
          INSERT INTO strategy_definitions (id, user_id, name, description)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(id, user_id) DO UPDATE SET name=excluded.name, description=excluded.description
        `,
        )
          .bind(id, user_id, body.name || "Unnamed", body.description || "")
          .run();

        // Sync the checklist: keep existing item IDs stable across edits
        // (update in place) so trade grading history doesn't get silently
        // orphaned every time a strategy is edited. Only new items get a
        // fresh ID, and items the user removed get pruned (along with any
        // grading results that reference them).
        if (Array.isArray(body.checklist)) {
          const items = body.checklist.filter(
            (it) => it && typeof it.text === "string" && it.text.trim() !== "",
          );

          const keptIds = [];
          const batch = [];
          items.forEach((it, idx) => {
            if (it.id) {
              keptIds.push(it.id);
              batch.push(
                env.DB.prepare(
                  "UPDATE strategy_checklist_items SET text = ?, item_order = ? WHERE id = ? AND strategy_id = ? AND user_id = ?",
                ).bind(it.text.trim(), idx, it.id, id, user_id),
              );
            } else {
              const newId = crypto.randomUUID();
              keptIds.push(newId);
              batch.push(
                env.DB.prepare(
                  "INSERT INTO strategy_checklist_items (id, strategy_id, user_id, text, item_order) VALUES (?, ?, ?, ?, ?)",
                ).bind(newId, id, user_id, it.text.trim(), idx),
              );
            }
          });
          if (batch.length > 0) await env.DB.batch(batch);

          // Prune items that were removed in the editor.
          const existingRes = await env.DB.prepare(
            "SELECT id FROM strategy_checklist_items WHERE strategy_id = ? AND user_id = ?",
          )
            .bind(id, user_id)
            .all();
          const removedIds = (existingRes.results || [])
            .map((r) => r.id)
            .filter((existingId) => !keptIds.includes(existingId));
          if (removedIds.length > 0) {
            const placeholders = removedIds.map(() => "?").join(",");
            await env.DB.prepare(
              `DELETE FROM strategy_checklist_items WHERE id IN (${placeholders})`,
            )
              .bind(...removedIds)
              .run();
            try {
              await env.DB.prepare(
                `DELETE FROM trade_checklist_results WHERE item_id IN (${placeholders})`,
              )
                .bind(...removedIds)
                .run();
            } catch (e) {}
          }
        }

        return new Response(JSON.stringify({ success: true, id }), {
          headers: corsHeaders,
        });
      }

      // --- TRADE STRATEGY ASSIGNMENT ROUTE (POST) ---
      if (request.method === "POST" && action === "trade_strategy") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }

        const account_id =
          body.account_id || url.searchParams.get("account_id") || "default";
        const db_key = `${user_id}:${account_id}`;

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS trade_strategies (
            license_key TEXT, ticket TEXT, strategy_id TEXT, PRIMARY KEY (license_key, ticket)
          )
        `,
        ).run();

        if (!body.strategy_id) {
          await env.DB.prepare(
            "DELETE FROM trade_strategies WHERE license_key = ? AND ticket = ?",
          )
            .bind(db_key, String(body.ticket))
            .run();
        } else {
          await env.DB.prepare(
            `
            INSERT INTO trade_strategies (license_key, ticket, strategy_id)
            VALUES (?, ?, ?)
            ON CONFLICT(license_key, ticket) DO UPDATE SET strategy_id=excluded.strategy_id
          `,
          )
            .bind(db_key, String(body.ticket), body.strategy_id)
            .run();
        }

        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      // --- TRADE CHECKLIST GRADING ROUTE (POST) - playbook compliance ---
      if (request.method === "POST" && action === "trade_checklist") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response("Invalid JSON", {
            status: 400,
            headers: corsHeaders,
          });
        }

        const account_id =
          body.account_id || url.searchParams.get("account_id") || "default";
        const db_key = `${user_id}:${account_id}`;

        await env.DB.prepare(
          `
          CREATE TABLE IF NOT EXISTS trade_checklist_results (
            license_key TEXT, ticket TEXT, item_id TEXT, passed INTEGER,
            PRIMARY KEY (license_key, ticket, item_id)
          )
        `,
        ).run();

        // Replace-all for this ticket's graded results (a handful of rows).
        await env.DB.prepare(
          "DELETE FROM trade_checklist_results WHERE license_key = ? AND ticket = ?",
        )
          .bind(db_key, String(body.ticket))
          .run();

        const results = Array.isArray(body.results) ? body.results : [];
        if (results.length > 0) {
          const stmt = env.DB.prepare(
            "INSERT INTO trade_checklist_results (license_key, ticket, item_id, passed) VALUES (?, ?, ?, ?)",
          );
          const batch = results
            .filter((r) => r && r.item_id)
            .map((r) =>
              stmt.bind(db_key, String(body.ticket), r.item_id, r.passed ? 1 : 0),
            );
          if (batch.length > 0) await env.DB.batch(batch);
        }

        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      // --- FETCH DATA ROUTES (GET) ---
      // Only gate this behind auth for real API calls: either a known
      // `action`, or the frontend's bare "fetch trades" call (no action,
      // but always hits pathname /api). A plain GET for "/", "/index.html",
      // "/style.css" etc. has neither, and must fall through to the ASSETS
      // fallback at the bottom of this function instead of 401ing before
      // the page can even load.
      if (
        request.method === "GET" &&
        (action || url.pathname === "/api")
      ) {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        const account_id = url.searchParams.get("account_id") || "default";
        const db_key = `${user_id}:${account_id}`;

        if (action === "settings") {
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS user_settings (
                license_key TEXT PRIMARY KEY,
                kill_switch_active INTEGER DEFAULT 0,
                max_daily_loss REAL DEFAULT 0,
                daily_profit_limit_active INTEGER DEFAULT 0,
                daily_profit_limit REAL DEFAULT 0
              )
            `,
          ).run();
          try {
            await env.DB.prepare("ALTER TABLE user_settings ADD COLUMN daily_profit_limit_active INTEGER DEFAULT 0").run();
          } catch (e) {}
          try {
            await env.DB.prepare("ALTER TABLE user_settings ADD COLUMN daily_profit_limit REAL DEFAULT 0").run();
          } catch (e) {}

          const res = await env.DB.prepare(
            "SELECT kill_switch_active, max_daily_loss, daily_profit_limit_active, daily_profit_limit FROM user_settings WHERE license_key = ?",
          )
            .bind(db_key)
            .first();
          return new Response(
            JSON.stringify(
              res || {
                kill_switch_active: 0,
                max_daily_loss: 0,
                daily_profit_limit_active: 0,
                daily_profit_limit: 0,
              },
            ),
            { headers: corsHeaders },
          );
        }

        if (action === "notifications") {
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS notifications (
                id TEXT PRIMARY KEY,
                recipient_user_id TEXT,
                actor_user_id TEXT,
                actor_username TEXT,
                type TEXT,
                post_id TEXT,
                extra TEXT,
                is_read INTEGER DEFAULT 0,
                created_at INTEGER
              )
            `,
          ).run();

          const { results } = await env.DB.prepare(
            "SELECT id, actor_username, type, post_id, extra, is_read, created_at FROM notifications WHERE recipient_user_id = ? ORDER BY created_at DESC LIMIT 30",
          )
            .bind(user_id)
            .all();
          const unreadRes = await env.DB.prepare(
            "SELECT COUNT(*) as count FROM notifications WHERE recipient_user_id = ? AND is_read = 0",
          )
            .bind(user_id)
            .first();

          return new Response(
            JSON.stringify({
              notifications: results || [],
              unread_count: (unreadRes && unreadRes.count) || 0,
            }),
            { headers: corsHeaders },
          );
        }

        if (action === "journal") {
          const dateStr =
            url.searchParams.get("date") ||
            new Date().toISOString().split("T")[0];
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS journal (
                license_key TEXT, date TEXT, content TEXT,
                plan_followed INTEGER, emotional_state INTEGER, mood TEXT,
                PRIMARY KEY (license_key, date)
              )
            `,
          ).run();
          try {
            await env.DB.prepare(
              "ALTER TABLE journal ADD COLUMN plan_followed INTEGER",
            ).run();
          } catch (e) {}
          try {
            await env.DB.prepare(
              "ALTER TABLE journal ADD COLUMN emotional_state INTEGER",
            ).run();
          } catch (e) {}
          try {
            await env.DB.prepare("ALTER TABLE journal ADD COLUMN mood TEXT").run();
          } catch (e) {}
          const res = await env.DB.prepare(
            "SELECT content, plan_followed, emotional_state, mood FROM journal WHERE license_key = ? AND date = ?",
          )
            .bind(db_key, dateStr)
            .first();
          return new Response(
            JSON.stringify(
              res || {
                content: "",
                plan_followed: null,
                emotional_state: null,
                mood: null,
              },
            ),
            { headers: corsHeaders },
          );
        }

        if (action === "journal_history") {
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS journal (
                license_key TEXT, date TEXT, content TEXT,
                plan_followed INTEGER, emotional_state INTEGER, mood TEXT,
                PRIMARY KEY (license_key, date)
              )
            `,
          ).run();
          const { results } = await env.DB.prepare(
            "SELECT date, plan_followed, emotional_state, mood FROM journal WHERE license_key = ? AND mood IS NOT NULL ORDER BY date DESC LIMIT 180",
          )
            .bind(db_key)
            .all();
          return new Response(JSON.stringify(results || []), {
            headers: corsHeaders,
          });
        }

        // Lightweight: just which dates actually have a real journal entry
        // (not an empty row created by opening+saving without filling
        // anything), so the calendar/daily-stats table can highlight them.
        if (action === "journal_dates") {
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS journal (
                license_key TEXT, date TEXT, content TEXT,
                plan_followed INTEGER, emotional_state INTEGER, mood TEXT,
                PRIMARY KEY (license_key, date)
              )
            `,
          ).run();
          const { results } = await env.DB.prepare(
            `SELECT date FROM journal WHERE license_key = ? AND (
              (content IS NOT NULL AND TRIM(content) != '')
              OR plan_followed IS NOT NULL
              OR emotional_state IS NOT NULL
              OR mood IS NOT NULL
            )`,
          )
            .bind(db_key)
            .all();
          return new Response(
            JSON.stringify((results || []).map((r) => r.date)),
            { headers: corsHeaders },
          );
        }

        // @mention autocomplete: prefix search over registered usernames.
        if (action === "community_users_search") {
          const q = (url.searchParams.get("q") || "").trim();
          if (!q) {
            return new Response(JSON.stringify([]), { headers: corsHeaders });
          }
          const { results } = await env.DB.prepare(
            "SELECT username FROM users WHERE username IS NOT NULL AND username LIKE ? ORDER BY username ASC LIMIT 8",
          )
            .bind(`${q}%`)
            .all();
          return new Response(
            JSON.stringify((results || []).map((r) => r.username)),
            { headers: corsHeaders },
          );
        }

        if (action === "notes") {
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS trade_notes (
                license_key TEXT, ticket TEXT, note TEXT, PRIMARY KEY (license_key, ticket)
              )
            `,
          ).run();
          const { results } = await env.DB.prepare(
            "SELECT ticket, note FROM trade_notes WHERE license_key = ?",
          )
            .bind(db_key)
            .all();
          return new Response(JSON.stringify(results), {
            headers: corsHeaders,
          });
        }

        if (action === "strategies") {
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS strategy_definitions (
                id TEXT, user_id TEXT, name TEXT, description TEXT, PRIMARY KEY (id, user_id)
              )
            `,
          ).run();
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS strategy_checklist_items (
                id TEXT PRIMARY KEY, strategy_id TEXT, user_id TEXT, text TEXT, item_order INTEGER
              )
            `,
          ).run();
          const { results } = await env.DB.prepare(
            "SELECT id, name, description FROM strategy_definitions WHERE user_id = ?",
          )
            .bind(user_id)
            .all();

          const { results: checklistRows } = await env.DB.prepare(
            "SELECT id, strategy_id, text FROM strategy_checklist_items WHERE user_id = ? ORDER BY item_order ASC",
          )
            .bind(user_id)
            .all();
          const checklistByStrategy = {};
          (checklistRows || []).forEach((row) => {
            if (!checklistByStrategy[row.strategy_id]) checklistByStrategy[row.strategy_id] = [];
            checklistByStrategy[row.strategy_id].push({ id: row.id, text: row.text });
          });
          const withChecklist = (results || []).map((s) => ({
            ...s,
            checklist: checklistByStrategy[s.id] || [],
          }));

          return new Response(JSON.stringify(withChecklist), {
            headers: corsHeaders,
          });
        }

        if (action === "trade_checklist") {
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS trade_checklist_results (
                license_key TEXT, ticket TEXT, item_id TEXT, passed INTEGER,
                PRIMARY KEY (license_key, ticket, item_id)
              )
            `,
          ).run();
          const { results } = await env.DB.prepare(
            "SELECT ticket, item_id, passed FROM trade_checklist_results WHERE license_key = ?",
          )
            .bind(db_key)
            .all();
          return new Response(JSON.stringify(results || []), {
            headers: corsHeaders,
          });
        }

        if (action === "images") {
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS trade_images (
                license_key TEXT, ticket TEXT, img_before TEXT, img_after TEXT, PRIMARY KEY (license_key, ticket)
              )
            `,
          ).run();
          const { results } = await env.DB.prepare(
            "SELECT ticket, img_before, img_after FROM trade_images WHERE license_key = ?",
          )
            .bind(db_key)
            .all();
          return new Response(JSON.stringify(results), {
            headers: corsHeaders,
          });
        }

        if (action === "trade_strategy") {
          await env.DB.prepare(
            `
              CREATE TABLE IF NOT EXISTS trade_strategies (
                license_key TEXT, ticket TEXT, strategy_id TEXT, PRIMARY KEY (license_key, ticket)
              )
            `,
          ).run();
          const { results } = await env.DB.prepare(
            "SELECT ticket, strategy_id FROM trade_strategies WHERE license_key = ?",
          )
            .bind(db_key)
            .all();
          return new Response(JSON.stringify(results), {
            headers: corsHeaders,
          });
        }

        if (!action) {
          const { results } = await env.DB.prepare(
            "SELECT * FROM trades WHERE license_key = ? ORDER BY close_time DESC, CAST(ticket AS INTEGER) DESC",
          )
            .bind(db_key)
            .all();

          await env.DB.prepare(
            "CREATE TABLE IF NOT EXISTS account_balances (license_key TEXT PRIMARY KEY, balance REAL)",
          ).run();
          try {
            await env.DB.prepare(
              "ALTER TABLE account_balances ADD COLUMN server_time INTEGER",
            ).run();
          } catch (e) {}
          const balanceRes = await env.DB.prepare(
            "SELECT balance, server_time FROM account_balances WHERE license_key = ?",
          )
            .bind(db_key)
            .first();
          const current_balance = balanceRes ? balanceRes.balance : 0;
          const server_time = balanceRes ? balanceRes.server_time : null;

          // Deduplicate trades by normalized string ticket (removes DB duplicates from legacy REAL vs TEXT ticket format)
          const uniqueTradesMap = new Map();
          (results || []).forEach((t) => {
            const normTicket = String(t.ticket).split(".")[0];
            if (!uniqueTradesMap.has(normTicket)) {
              uniqueTradesMap.set(normTicket, { ...t, ticket: normTicket });
            }
          });
          const uniqueTrades = Array.from(uniqueTradesMap.values());

          return new Response(
            JSON.stringify({ trades: uniqueTrades, current_balance, server_time }),
            { headers: corsHeaders },
          );
        }
      }

      // --- DELETE ACCOUNT ROUTE ---
      if (request.method === "DELETE" && action === "account") {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        const account_id = url.searchParams.get("account_id");
        if (!account_id)
          return new Response("Missing account_id", {
            status: 400,
            headers: corsHeaders,
          });

        const db_key = `${user_id}:${account_id}`;

        await env.DB.prepare("DELETE FROM trades WHERE license_key = ?")
          .bind(db_key)
          .run();
        await env.DB.prepare("DELETE FROM journal WHERE license_key = ?")
          .bind(db_key)
          .run();
        await env.DB.prepare("DELETE FROM trade_notes WHERE license_key = ?")
          .bind(db_key)
          .run();
        await env.DB.prepare(
          "DELETE FROM trade_strategies WHERE license_key = ?",
        )
          .bind(db_key)
          .run();
        await env.DB.prepare(
          "DELETE FROM trade_checklist_results WHERE license_key = ?",
        )
          .bind(db_key)
          .run();
        await env.DB.prepare("DELETE FROM trade_images WHERE license_key = ?")
          .bind(db_key)
          .run();
        await env.DB.prepare("DELETE FROM user_settings WHERE license_key = ?")
          .bind(db_key)
          .run();
        await env.DB.prepare(
          "DELETE FROM user_accounts WHERE user_id = ? AND license_key = ?",
        )
          .bind(user_id, account_id)
          .run();

        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      // --- RESET DATABASE ROUTE ---
      if (request.method === "DELETE" && !action) {
        const user_id = await authenticateUser(request, env);
        if (!user_id)
          return new Response("Unauthorized", {
            status: 401,
            headers: corsHeaders,
          });

        const account_id = url.searchParams.get("account_id") || "default";
        const db_key = `${user_id}:${account_id}`;

        await env.DB.prepare("DELETE FROM trades WHERE license_key = ?")
          .bind(db_key)
          .run();
        return new Response(JSON.stringify({ success: true }), {
          headers: corsHeaders,
        });
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response("Not found", { status: 404, headers: corsHeaders });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: corsHeaders,
      });
    }
  },
};
