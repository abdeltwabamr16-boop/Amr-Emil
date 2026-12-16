/* Amr Mail — Cloudflare Worker.
   Serves the static site (env.ASSETS) and proxies ONLY the allowlisted
   temp-mail provider endpoints below, so the browser can use providers
   that block direct calls (CORS). This is NOT an open proxy: every route
   is matched exactly, methods are fixed, and upstream URLs are built here. */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

const EMAIL_RE = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const LOCAL_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function jsonResponse(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

async function proxy(upstreamUrl, init) {
  let res;
  try {
    res = await fetch(upstreamUrl, init);
  } catch (e) {
    return jsonResponse({ error: "upstream_unreachable" }, 502);
  }
  const body = await res.text();
  return new Response(body, {
    status: res.status,
    headers: {
      "Content-Type": res.headers.get("Content-Type") || "application/json",
      ...CORS_HEADERS,
    },
  });
}

async function readJsonBody(request) {
  try {
    const data = await request.json();
    return data && typeof data === "object" ? data : null;
  } catch (e) {
    return null;
  }
}

/* Aggregated, currently-active domain lists for the picker.
   Each provider is fetched independently; failures yield an empty list. */
async function handleDomains() {
  const out = { tempmail: [], mailtm: [] };
  const jobs = [
    fetch("https://api.internal.temp-mail.io/api/v3/domains")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (j && Array.isArray(j.domains)) {
          out.tempmail = j.domains
            .map((d) => String((d && d.name) || "").toLowerCase())
            .filter((d) => DOMAIN_RE.test(d));
        }
      })
      .catch(() => {}),
    fetch("https://api.mail.tm/domains", { headers: { "Accept": "application/ld+json", "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        const members = j && j["hydra:member"];
        if (Array.isArray(members)) {
          out.mailtm = members
            .filter((d) => d && d.isActive !== false && !d.isPrivate)
            .map((d) => String(d.domain || "").toLowerCase())
            .filter((d) => DOMAIN_RE.test(d));
        }
      })
      .catch(() => {}),
  ];
  await Promise.all(jobs);
  const res = jsonResponse(out, 200);
  res.headers.set("Cache-Control", "public, max-age=600");
  return res;
}

async function handleApi(request, url) {
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  /* ---- domain lists ---- */
  if (path === "/api/domains" && method === "GET") return handleDomains();

  /* ---- temp-mail.io ---- */
  if (path === "/api/tempmail/email/new" && method === "POST") {
    const body = await readJsonBody(request);
    const name = String((body && body.name) || "").toLowerCase();
    const domain = String((body && body.domain) || "").toLowerCase();
    if (!LOCAL_RE.test(name) || !DOMAIN_RE.test(domain)) {
      return jsonResponse({ error: "invalid_name_or_domain" }, 400);
    }
    return proxy("https://api.internal.temp-mail.io/api/v3/email/new", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, domain }),
    });
  }
  let m = path.match(/^\/api\/tempmail\/email\/([^/]+)\/messages$/);
  if (m && method === "GET") {
    const address = decodeURIComponent(m[1]).toLowerCase();
    if (!EMAIL_RE.test(address)) return jsonResponse({ error: "invalid_address" }, 400);
    return proxy(
      "https://api.internal.temp-mail.io/api/v3/email/" + address + "/messages" /* address validated by EMAIL_RE; upstream rejects %40 */,
      { method: "GET" }
    );
  }

  /* ---- mail.tm ---- */
  if ((path === "/api/mailtm/accounts" || path === "/api/mailtm/token") && method === "POST") {
    const body = await readJsonBody(request);
    const address = String((body && body.address) || "").toLowerCase();
    const password = String((body && body.password) || "");
    if (!EMAIL_RE.test(address) || password.length < 6 || password.length > 200) {
      return jsonResponse({ error: "invalid_credentials" }, 400);
    }
    return proxy("https://api.mail.tm" + path.slice("/api/mailtm".length), {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/ld+json", "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36" },
      body: JSON.stringify({ address, password }),
    });
  }
  if (path === "/api/mailtm/messages" && method === "GET") {
    const auth = request.headers.get("Authorization") || "";
    if (!/^Bearer [A-Za-z0-9._-]+$/.test(auth)) {
      return jsonResponse({ error: "missing_token" }, 401);
    }
    return proxy("https://api.mail.tm/messages?page=1", {
      method: "GET",
      headers: { Authorization: auth },
    });
  }
  m = path.match(/^\/api\/mailtm\/messages\/([^/]+)$/);
  if (m && method === "GET") {
    const auth = request.headers.get("Authorization") || "";
    if (!/^Bearer [A-Za-z0-9._-]+$/.test(auth)) {
      return jsonResponse({ error: "missing_token" }, 401);
    }
    if (!ID_RE.test(m[1])) return jsonResponse({ error: "invalid_id" }, 400);
    return proxy("https://api.mail.tm/messages/" + encodeURIComponent(m[1]), {
      method: "GET",
      headers: { Authorization: auth },
    });
  }

  /* ---- catchmail.io (public inboxes) ---- */
  if (path === "/api/catchmail/mailbox" && method === "GET") {
    const address = String(url.searchParams.get("address") || "").toLowerCase();
    if (!EMAIL_RE.test(address)) return jsonResponse({ error: "invalid_address" }, 400);
    return proxy(
      "https://api.catchmail.io/api/v1/mailbox?address=" + encodeURIComponent(address),
      { method: "GET" }
    );
  }
  m = path.match(/^\/api\/catchmail\/message\/([^/]+)$/);
  if (m && method === "GET") {
    const mailbox = String(url.searchParams.get("mailbox") || "").toLowerCase();
    if (!ID_RE.test(m[1]) || !EMAIL_RE.test(mailbox)) {
      return jsonResponse({ error: "invalid_request" }, 400);
    }
    return proxy(
      "https://api.catchmail.io/api/v1/message/" + encodeURIComponent(m[1]) +
        "?mailbox=" + encodeURIComponent(mailbox),
      { method: "GET" }
    );
  }

  return jsonResponse({ error: "not_found" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return handleApi(request, url);
    }
    if (env && env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
};
