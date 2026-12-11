require("dotenv").config();

const express = require("express");
const path = require("path");
const crypto = require("crypto");
const QRCode = require("qrcode");
const { createClient } = require("@supabase/supabase-js");

const app = express();

app.set("trust proxy", 1);

const PORT = process.env.PORT || 3000;
// No fallbacks: a default password/secret in a public repo would let anyone log in or forge admin cookies.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || "";
const ADMIN_ENABLED = Boolean(ADMIN_PASSWORD && SESSION_SECRET);

if (!ADMIN_ENABLED) {
  console.warn("ADMIN_PASSWORD dan/atau SESSION_SECRET belum di-set: login admin dinonaktifkan.");
}

const SUPABASE_URL =
  process.env.SUPABASE_URL ||
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL;

const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY;

const supabase = SUPABASE_URL && SUPABASE_ANON_KEY
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    })
  : null;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
  if (req.path === "/" || req.path.startsWith("/api") || req.path.startsWith("/attendance")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("Surrogate-Control", "no-store");
  }

  next();
});

app.use(express.static(path.join(__dirname, "public")));

function db() {
  if (!supabase) {
    throw new Error("Supabase belum dikonfigurasi. Isi SUPABASE_URL dan SUPABASE_ANON_KEY di Environment Variables.");
  }

  return supabase;
}

function cleanBaseUrl(value) {
  if (!value) return null;

  const cleaned = String(value).trim().replace(/\/+$/, "");

  if (!cleaned) return null;
  if (/^https?:\/\//i.test(cleaned)) return cleaned;

  return `https://${cleaned}`;
}

function getBaseUrl(req) {
  const configuredUrl = cleanBaseUrl(
    process.env.APP_URL ||
    process.env.VERCEL_PROJECT_PRODUCTION_URL ||
    process.env.VERCEL_URL
  );

  if (configuredUrl) return configuredUrl;

  const host = req.get("host");
  const proto = req.get("x-forwarded-proto") || "https";

  return `${proto}://${host}`.replace(/\/+$/, "");
}

function normalizeSessionId(value) {
  if (!value) return "";

  return decodeURIComponent(String(value))
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .split("?")[0]
    .split("#")[0]
    .replace(/\/+$/, "")
    .toLowerCase();
}

function getRequestedSessionId(req) {
  return normalizeSessionId(req.params.sessionId || req.query.sid || req.query.sessionId || req.query.id);
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function getCookie(req, name) {
  const cookieHeader = req.headers.cookie || "";
  const cookies = cookieHeader.split(";").map((cookie) => cookie.trim());

  for (const cookie of cookies) {
    const [key, ...valueParts] = cookie.split("=");
    if (key === name) {
      return decodeURIComponent(valueParts.join("="));
    }
  }

  return null;
}

function signToken(payload) {
  return crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(payload)
    .digest("hex");
}

function createAdminToken() {
  const timestamp = String(Date.now());
  const signature = signToken(timestamp);
  return `${timestamp}.${signature}`;
}

function safeEqual(a, b) {
  const aBuffer = Buffer.from(String(a));
  const bBuffer = Buffer.from(String(b));

  if (aBuffer.length !== bBuffer.length) return false;

  return crypto.timingSafeEqual(aBuffer, bBuffer);
}

function verifyAdminToken(token) {
  if (!token || !token.includes(".")) return false;

  const [timestamp, signature] = token.split(".");
  const createdAt = Number(timestamp);

  if (!createdAt || Number.isNaN(createdAt)) return false;

  const maxAgeMs = 1000 * 60 * 60 * 2;
  if (Date.now() - createdAt > maxAgeMs) return false;

  return safeEqual(signature, signToken(timestamp));
}

function setAdminCookie(res) {
  const token = createAdminToken();
  const secureFlag = process.env.NODE_ENV === "production" ? "; Secure" : "";

  res.setHeader(
    "Set-Cookie",
    `admin_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=7200${secureFlag}`
  );
}

function clearAdminCookie(res) {
  const secureFlag = process.env.NODE_ENV === "production" ? "; Secure" : "";

  res.setHeader(
    "Set-Cookie",
    `admin_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`
  );
}

function isAdmin(req) {
  if (!ADMIN_ENABLED) return false;
  return verifyAdminToken(getCookie(req, "admin_auth"));
}

function requireAdmin(req, res, next) {
  if (isAdmin(req)) return next();
  return res.redirect("/admin/login");
}

function requireAdminApi(req, res, next) {
  if (isAdmin(req)) return next();

  return res.status(401).json({
    success: false,
    message: "Unauthorized"
  });
}

function mapSessionRow(sessionRow) {
  return {
    sessionId: sessionRow.id,
    createdAt: sessionRow.created_at,
    usedAt: sessionRow.used_at,
    attendees: [],
    logs: []
  };
}

function mapAttendeeRow(attendeeRow) {
  return {
    name: attendeeRow.name,
    time: attendeeRow.attended_at
  };
}

function mapLogRow(logRow) {
  return {
    sessionId: logRow.session_id,
    name: logRow.name,
    status: logRow.status,
    reason: logRow.reason,
    time: logRow.created_at
  };
}

async function saveLog({ sessionId, name, status, reason, time }) {
  try {
    const { error } = await db().rpc("save_attendance_log", {
      p_session_id: sessionId || null,
      p_name: name || null,
      p_status: status,
      p_reason: reason,
      p_created_at: time || new Date().toISOString()
    });

    if (error) throw error;
  } catch (error) {
    console.error("SAVE_LOG_ERROR", {
      message: error.message,
      code: error.code || null,
      details: error.details || null,
      hint: error.hint || null
    });
  }
}

function sendInvalidQr(res) {
  return res.status(404).sendFile(path.join(__dirname, "public", "invalid-qr.html"));
}

function getEnvStatus() {
  return {
    NODE_ENV: process.env.NODE_ENV || null,
    APP_URL_EXISTS: Boolean(process.env.APP_URL),
    VERCEL_URL_EXISTS: Boolean(process.env.VERCEL_URL),
    ADMIN_PASSWORD_EXISTS: Boolean(process.env.ADMIN_PASSWORD),
    SESSION_SECRET_EXISTS: Boolean(process.env.SESSION_SECRET),
    SUPABASE_URL_EXISTS: Boolean(process.env.SUPABASE_URL),
    NEXT_PUBLIC_SUPABASE_URL_EXISTS: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL),
    VITE_SUPABASE_URL_EXISTS: Boolean(process.env.VITE_SUPABASE_URL),
    SUPABASE_ANON_KEY_EXISTS: Boolean(process.env.SUPABASE_ANON_KEY),
    NEXT_PUBLIC_SUPABASE_ANON_KEY_EXISTS: Boolean(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY),
    VITE_SUPABASE_ANON_KEY_EXISTS: Boolean(process.env.VITE_SUPABASE_ANON_KEY),
    resolvedSupabaseUrl: Boolean(SUPABASE_URL),
    resolvedSupabaseAnonKey: Boolean(SUPABASE_ANON_KEY)
  };
}

async function databaseDebugHandler(req, res) {
  const envStatus = getEnvStatus();

  if (!supabase) {
    return res.status(500).json({
      success: false,
      message: "Supabase env belum kebaca oleh Vercel runtime.",
      envStatus,
      fix: [
        "Pastikan env ada di Vercel Project Settings.",
        "Nama wajib: SUPABASE_URL dan SUPABASE_ANON_KEY.",
        "Pastikan dicentang untuk Production.",
        "Redeploy setelah env ditambahkan."
      ]
    });
  }

  try {
    const healthCheck = await db().rpc("attendance_health_check");

    if (healthCheck.error) {
      return res.status(500).json({
        success: false,
        message: "Supabase connect, tapi schema/RPC belum siap.",
        envStatus,
        supabaseError: {
          message: healthCheck.error.message,
          code: healthCheck.error.code || null,
          details: healthCheck.error.details || null,
          hint: healthCheck.error.hint || null
        }
      });
    }

    return res.json({
      success: true,
      message: "Supabase connected dan RPC attendance_health_check bisa dipanggil.",
      envStatus,
      baseUrl: getBaseUrl(req),
      database: healthCheck.data || null
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Database debug gagal.",
      envStatus,
      error: {
        message: error.message
      }
    });
  }
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/admin/login", (req, res) => {
  if (isAdmin(req)) return res.redirect("/admin");
  res.sendFile(path.join(__dirname, "views", "login.html"));
});

app.post("/admin/login", (req, res) => {
  const password = req.body.password || "";

  if (ADMIN_ENABLED && safeEqual(password, ADMIN_PASSWORD)) {
    setAdminCookie(res);
    return res.redirect("/admin");
  }

  clearAdminCookie(res);
  return res.redirect("/admin/login?error=1");
});

app.post("/admin/logout", (req, res) => {
  clearAdminCookie(res);
  return res.redirect("/admin/login");
});

app.get("/admin", requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, "views", "admin.html"));
});

app.get(["/api/debug/database", "/api/debug/supabase"], databaseDebugHandler);

app.get("/attendance", (req, res) => {
  const sessionId = getRequestedSessionId(req);

  if (!isUuid(sessionId)) return sendInvalidQr(res);

  return res.redirect(302, `/attendance/${sessionId}`);
});

app.get("/attendance/:sessionId", async (req, res) => {
  try {
    const sessionId = getRequestedSessionId(req);

    if (!isUuid(sessionId)) return sendInvalidQr(res);

    const { data: sessionStatus, error } = await db()
      .rpc("get_attendance_session_status", { p_session_id: sessionId })
      .single();

    if (error) throw error;
    if (!sessionStatus || !sessionStatus.session_exists) return sendInvalidQr(res);

    if (sessionStatus.is_used) {
      return res.status(410).sendFile(path.join(__dirname, "public", "qr-used.html"));
    }

    return res.sendFile(path.join(__dirname, "public", "attendance.html"));
  } catch (error) {
    console.error("ATTENDANCE_PAGE_ERROR", error);

    return res.status(500).send(`
      <h1>Terjadi kesalahan server</h1>
      <p>${error.message}</p>
      <p>Cek /api/debug/database untuk detail koneksi Supabase.</p>
    `);
  }
});

app.get("/thank-you", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "thank-you.html"));
});

app.post("/api/generate-session", async (req, res) => {
  try {
    const { data: insertedSession, error } = await db()
      .from("attendance_sessions")
      .insert({})
      .select("id, created_at, used_at")
      .single();

    if (error) throw error;

    const sessionId =
      insertedSession?.id ||
      insertedSession?.session_id ||
      insertedSession?.sessionId;

    if (!isUuid(sessionId)) {
      console.error("GENERATE_SESSION_EMPTY_DATA", insertedSession);

      return res.status(500).json({
        success: false,
        message: "Session gagal tersimpan ke Supabase.",
        debug: {
          insertedSession
        }
      });
    }

    const attendanceUrl = `${getBaseUrl(req)}/attendance/${sessionId}`;

    const qrCodeDataUrl = await QRCode.toDataURL(attendanceUrl, {
      errorCorrectionLevel: "M",
      margin: 2,
      scale: 8
    });

    return res.json({
      success: true,
      sessionId,
      attendanceUrl,
      qrCodeDataUrl
    });
  } catch (error) {
    console.error("GENERATE_SESSION_ERROR", {
      message: error.message,
      code: error.code || null,
      details: error.details || null,
      hint: error.hint || null
    });

    return res.status(500).json({
      success: false,
      message: "Gagal membuat QR Code",
      error: {
        message: error.message,
        code: error.code || null,
        details: error.details || null,
        hint: error.hint || null
      }
    });
  }
});

app.get("/api/sessions", requireAdminApi, async (req, res) => {
  try {
    const { data, error } = await db().rpc("get_admin_monitoring", {
      p_admin_token: SESSION_SECRET
    });

    if (error) throw error;

    return res.json({
      success: true,
      sessions: data?.sessions || [],
      globalLogs: data?.globalLogs || []
    });
  } catch (error) {
    console.error("GET_SESSIONS_ERROR", error);

    return res.status(500).json({
      success: false,
      message: "Gagal mengambil data monitoring",
      error: {
        message: error.message
      }
    });
  }
});

app.get("/api/session/:sessionId", requireAdminApi, async (req, res) => {
  try {
    const sessionId = getRequestedSessionId(req);

    if (!isUuid(sessionId)) {
      return res.status(404).json({
        success: false,
        message: "Session tidak ditemukan"
      });
    }

    const { data, error } = await db().rpc("get_admin_session_detail", {
      p_admin_token: SESSION_SECRET,
      p_session_id: sessionId
    });

    if (error) throw error;

    if (!data?.session) {
      return res.status(404).json({
        success: false,
        message: "Session tidak ditemukan"
      });
    }

    return res.json({
      success: true,
      session: data.session
    });
  } catch (error) {
    console.error("GET_SESSION_DETAIL_ERROR", error);

    return res.status(500).json({
      success: false,
      message: "Gagal mengambil session",
      error: {
        message: error.message
      }
    });
  }
});

app.post("/api/attendance/:sessionId", async (req, res) => {
  const sessionId = getRequestedSessionId(req);
  const rawName = req.body.name || "";
  const name = rawName.trim();

  try {
    if (!isUuid(sessionId)) {
      await saveLog({
        sessionId,
        name,
        status: "failed",
        reason: "SessionId tidak valid"
      });

      return res.status(400).json({
        success: false,
        message: "Absen belum berhasil"
      });
    }

    if (!name) {
      await saveLog({
        sessionId,
        name: rawName,
        status: "failed",
        reason: "Nama kosong"
      });

      return res.status(400).json({
        success: false,
        message: "Nama wajib diisi"
      });
    }

    const { data: result, error } = await db()
      .rpc("mark_attendance_once", {
        p_session_id: sessionId,
        p_name: name
      })
      .single();

    if (error) throw error;

    if (!result.success) {
      const reason = result.message === "QR ini sudah digunakan untuk absen"
        ? "QR sudah digunakan"
        : "SessionId tidak valid";

      await saveLog({
        sessionId,
        name,
        status: "failed",
        reason
      });

      return res.status(409).json({
        success: false,
        message: result.message || "Absen belum berhasil"
      });
    }

    await saveLog({
      sessionId,
      name,
      status: "success",
      reason: "Absen berhasil",
      time: result.attended_at
    });

    return res.json({
      success: true,
      message: "Absen berhasil"
    });
  } catch (error) {
    console.error("ATTENDANCE_SUBMIT_ERROR", {
      message: error.message,
      code: error.code || null,
      details: error.details || null,
      hint: error.hint || null
    });

    return res.status(500).json({
      success: false,
      message: "Absen belum berhasil",
      error: {
        message: error.message,
        code: error.code || null,
        details: error.details || null,
        hint: error.hint || null
      }
    });
  }
});

if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running at http://localhost:${PORT}`);
    console.log(`Admin login: http://localhost:${PORT}/admin/login`);
  });
}

module.exports = app;
