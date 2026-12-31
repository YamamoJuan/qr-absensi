const test = require("node:test");
const assert = require("node:assert/strict");

process.env.ADMIN_PASSWORD = "test-admin-password";
process.env.SESSION_SECRET = "test-session-secret-at-least-20-chars";
for (const key of [
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "VITE_SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "VITE_SUPABASE_ANON_KEY"
]) {
  delete process.env[key];
}

const app = require("../server");

let server;
let baseUrl;

test.before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

test("debug endpoint requires admin auth", async () => {
  const res = await fetch(`${baseUrl}/api/debug/database`);

  assert.equal(res.status, 401);
  assert.equal((await res.json()).success, false);
});

test("wrong password is rejected", async () => {
  const res = await fetch(`${baseUrl}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=kasming",
    redirect: "manual"
  });

  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/admin/login?error=1");
  assert.match(res.headers.get("set-cookie"), /^admin_auth=;.*Max-Age=0/);
});

test("admin cookie unlocks the debug endpoint", async () => {
  const login = await fetch(`${baseUrl}/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=test-admin-password",
    redirect: "manual"
  });

  assert.equal(login.status, 302);
  assert.equal(login.headers.get("location"), "/admin");

  const cookie = login.headers.get("set-cookie").split(";")[0];
  const res = await fetch(`${baseUrl}/api/debug/database`, {
    headers: { cookie }
  });
  const body = await res.json();

  // No Supabase env in this test, so the handler reports a config error instead of 401.
  assert.equal(res.status, 500);
  assert.equal(body.success, false);
  assert.ok(body.envStatus);
});
