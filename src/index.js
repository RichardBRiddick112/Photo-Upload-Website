// Event photo sharing: a Cloudflare Worker that stores guest photos and videos
// in R2 and serves the static site from /public.
//
// Routes:
//   GET  /api/config            -> { title, tagline, subtitle, icon, maxVideoSeconds }
//   GET  /api/photos            -> { photos: [...] } sorted by when each was taken
//   POST /api/upload            -> multipart form: file, thumb, name, width, height, taken
//                                  (for files up to ~90 MB)
//   POST /api/mpu/create        -> start a chunked upload for big files (videos);
//                                  form: type, size, thumb, name, width, height, taken
//   PUT  /api/mpu/part?id=&uploadId=&part=N   -> raw chunk body, returns { etag }
//   POST /api/mpu/complete      -> JSON { id, uploadId, parts: [{ partNumber, etag }] }
//   POST /api/mpu/abort         -> JSON { id, uploadId }
//   POST /api/delete            -> JSON { id, owner } (the uploader's key) or { id, admin } (password)
//   POST /api/admin             -> JSON { password } -> { ok } checks the admin password
//   GET  /api/download-all      -> one .zip of every photo and video, in the order they were taken
//   GET  /img/<key>             -> the stored file (supports Range for video playback)

const MAX_SINGLE = 90 * 1024 * 1024;        // single-request uploads (Workers limit is 100 MB)
const MAX_FILE = 4 * 1024 * 1024 * 1024;    // 4 GB per file via chunked upload
const MAX_THUMB = 2 * 1024 * 1024;

const TYPES = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/3gpp": ".3gp",
  "video/x-m4v": ".m4v",
};

import { planZip, setZipTimeZone, writeZip } from "./zip.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Cameras only work on secure (https) pages, so always send visitors to https.
    if (url.protocol === "http:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    const path = url.pathname;
    const method = request.method;

    try {
      if (path === "/api/config" && method === "GET") {
        return json({
          title: env.SITE_TITLE || "Our Event",
          tagline: env.SITE_TAGLINE || "",
          subtitle: env.SITE_SUBTITLE || "",
          icon: env.SITE_ICON || "",
          maxVideoSeconds: Number(env.MAX_VIDEO_SECONDS) || 120,
        });
      }
      if (path === "/api/photos" && method === "GET") return listPhotos(env);
      if (path === "/api/download-all" && method === "GET") return downloadAll(env, ctx);
      if (path === "/api/upload" && method === "POST") return upload(request, env);
      if (path === "/api/mpu/create" && method === "POST") return mpuCreate(request, env);
      if (path === "/api/mpu/part" && method === "PUT") return mpuPart(request, env, url);
      if (path === "/api/mpu/complete" && method === "POST") return mpuComplete(request, env);
      if (path === "/api/mpu/abort" && method === "POST") return mpuAbort(request, env);
      if (path === "/api/delete" && method === "POST") return deleteItem(request, env);
      if (path === "/api/admin" && method === "POST") return adminCheck(request, env);
      if (path.startsWith("/img/") && (method === "GET" || method === "HEAD")) {
        return serveFile(request, env, decodeURIComponent(path.slice(5)));
      }
      if (path.startsWith("/api/")) return json({ error: "Not found" }, 404);
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(err);
      return json({ error: "Something went wrong. Please try again." }, 500);
    }
  },
};

// ---------- Listing ----------

// Everything in the bucket, sorted by when each photo or video was taken (falling back to upload time).
async function listAll(env) {
  const items = [];
  let cursor;
  do {
    const listed = await env.PHOTOS.list({ prefix: "photos/", cursor, limit: 1000, include: ["customMetadata"] });
    for (const obj of listed.objects) {
      const meta = obj.customMetadata || {};
      const uploaded = new Date(obj.uploaded).getTime();
      items.push({ obj, meta, id: obj.key.slice("photos/".length), uploaded, taken: Number(meta.taken) || uploaded });
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  items.sort((a, b) => a.taken - b.taken || a.uploaded - b.uploaded);
  return items;
}

async function listPhotos(env) {
  // An event's worth of uploads fits comfortably in one response.
  const photos = (await listAll(env)).map(({ obj, meta, id, uploaded, taken }) => ({
    id,
    kind: meta.kind === "video" ? "video" : "photo",
    src: `/img/photos/${encodeURIComponent(id)}`,
    thumb: meta.hasThumb === "1" ? `/img/thumbs/${encodeURIComponent(id)}` : null,
    name: meta.name || "",
    width: Number(meta.width) || null,
    height: Number(meta.height) || null,
    size: obj.size,
    taken,
    owner: meta.owner || "",
    uploaded,
  }));
  return json({ photos }, 200, { "cache-control": "no-store" });
}

async function downloadAll(env, ctx) {
  const items = await listAll(env);
  if (!items.length) return json({ error: "There are no photos yet." }, 404);
  setZipTimeZone(env.TIME_ZONE || "America/Los_Angeles");

  // "0001 - Aunt Linda.jpg", numbered in the order they were taken.
  const pad = Math.max(4, String(items.length).length);
  const clean = (t) => String(t).replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim();
  const plan = planZip(items.map((it, i) => {
    const ext = (it.id.match(/\.[a-z0-9]+$/) || [""])[0];
    const who = clean(it.meta.name || "");
    return {
      key: it.obj.key,
      size: it.obj.size,
      date: it.taken,
      name: `${String(i + 1).padStart(pad, "0")}${who ? " - " + who : ""}${ext}`,
    };
  }));

  const title = clean(env.SITE_TITLE || "Event") || "Event";
  const filename = `${title} photos.zip`;
  const { readable, writable } = new FixedLengthStream(plan.total);
  ctx.waitUntil(writeZip(env.PHOTOS, plan, writable));
  return new Response(readable, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="event-photos.zip"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "cache-control": "no-store",
    },
  });
}

// ---------- Shared upload helpers ----------

function newId(type) {
  // Inverted timestamp so the newest uploads list first.
  const inv = (9999999999999 - Date.now()).toString().padStart(13, "0");
  return `${inv}-${crypto.randomUUID().slice(0, 8)}${TYPES[type] || ""}`;
}

async function metaFrom(form, type, hasThumb) {
  const owner = String(form.get("owner") || "");
  return {
    name: String(form.get("name") || "").trim().slice(0, 60),
    width: String(parseInt(form.get("width")) || ""),
    height: String(parseInt(form.get("height")) || ""),
    kind: type.startsWith("video/") ? "video" : "photo",
    taken: validTaken(form.get("taken")),
    hasThumb: hasThumb ? "1" : "0",
    // Hash of a random key kept on the uploader's phone, so they can delete their own uploads later.
    owner: /^[0-9a-f]{32,64}$/.test(owner) ? await sha256(owner) : "",
  };
}

async function saveThumb(env, form, id) {
  const thumb = form.get("thumb");
  if (!thumb || typeof thumb === "string" || thumb.size === 0 || thumb.size > MAX_THUMB) return false;
  await env.PHOTOS.put(`thumbs/${id}`, thumb.stream(), { httpMetadata: { contentType: "image/jpeg" } });
  return true;
}

// Capture time in ms since 1970, read from the photo/video on the guest's phone.
function validTaken(v) {
  const t = Number(v);
  const min = Date.UTC(2000, 0, 1);
  return t > min && t < Date.now() + 2 * 86400000 ? String(Math.round(t)) : "";
}

const validId = (id) => /^\d{13}-[0-9a-f]{8}\.[a-z0-9]+$/.test(String(id || ""));

// ---------- Single-request upload ----------

async function upload(request, env) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_SINGLE + MAX_THUMB + 64 * 1024) return json({ error: "That file is too large to send in one go." }, 413);

  const form = await request.formData();

  const file = form.get("file");
  if (!file || typeof file === "string") return json({ error: "No file was attached." }, 400);
  if (!TYPES[file.type]) return json({ error: "Only photos and videos can be uploaded." }, 415);
  if (file.size > MAX_SINGLE) return json({ error: "That file is too large to send in one go." }, 413);

  const id = newId(file.type);
  const hasThumb = await saveThumb(env, form, id);
  await env.PHOTOS.put(`photos/${id}`, file.stream(), {
    httpMetadata: { contentType: file.type },
    customMetadata: await metaFrom(form, file.type, hasThumb),
  });
  return json({ ok: true, id });
}

// ---------- Chunked (multipart) upload for big files ----------

async function mpuCreate(request, env) {
  const form = await request.formData();

  const type = String(form.get("type") || "");
  const size = Number(form.get("size") || 0);
  if (!TYPES[type]) return json({ error: "Only photos and videos can be uploaded." }, 415);
  if (size > MAX_FILE) return json({ error: "That file is too large (4 GB max)." }, 413);

  const id = newId(type);
  const hasThumb = await saveThumb(env, form, id);
  const mpu = await env.PHOTOS.createMultipartUpload(`photos/${id}`, {
    httpMetadata: { contentType: type },
    customMetadata: await metaFrom(form, type, hasThumb),
  });
  return json({ id, uploadId: mpu.uploadId });
}

async function mpuPart(request, env, url) {
  const id = url.searchParams.get("id");
  const uploadId = url.searchParams.get("uploadId");
  const part = parseInt(url.searchParams.get("part"));
  if (!validId(id) || !uploadId || !(part >= 1 && part <= 10000) || !request.body) {
    return json({ error: "Bad upload request." }, 400);
  }
  const mpu = env.PHOTOS.resumeMultipartUpload(`photos/${id}`, uploadId);
  const uploaded = await mpu.uploadPart(part, request.body);
  return json({ partNumber: uploaded.partNumber, etag: uploaded.etag });
}

async function mpuComplete(request, env) {
  const { id, uploadId, parts } = await request.json();
  if (!validId(id) || !uploadId || !Array.isArray(parts) || !parts.length) {
    return json({ error: "Bad upload request." }, 400);
  }
  const mpu = env.PHOTOS.resumeMultipartUpload(`photos/${id}`, uploadId);
  await mpu.complete(parts.map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })));
  return json({ ok: true, id });
}

async function mpuAbort(request, env) {
  const { id, uploadId } = await request.json();
  if (!validId(id) || !uploadId) return json({ error: "Bad upload request." }, 400);
  try {
    await env.PHOTOS.resumeMultipartUpload(`photos/${id}`, uploadId).abort();
  } catch (_) {}
  await env.PHOTOS.delete(`thumbs/${id}`);
  return json({ ok: true });
}

// ---------- Deleting ----------

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Compares hashes so the check takes the same time whatever the guess.
async function isAdmin(env, password) {
  if (!env.ADMIN_PASSWORD || !password) return false;
  const a = new TextEncoder().encode(await sha256(password));
  const b = new TextEncoder().encode(await sha256(env.ADMIN_PASSWORD));
  return crypto.subtle.timingSafeEqual(a, b);
}

async function adminCheck(request, env) {
  const { password } = await request.json().catch(() => ({}));
  if (!env.ADMIN_PASSWORD) return json({ error: "No admin password is set up for this site yet." }, 400);
  if (!(await isAdmin(env, password))) return json({ error: "That password isn't right." }, 403);
  return json({ ok: true });
}

async function deleteItem(request, env) {
  const { id, owner, admin } = await request.json().catch(() => ({}));
  if (!validId(id)) return json({ error: "Bad request." }, 400);

  const head = await env.PHOTOS.head(`photos/${id}`);
  if (!head) return json({ ok: true }); // already gone

  const isOwner = owner && head.customMetadata?.owner && (await sha256(owner)) === head.customMetadata.owner;
  if (!isOwner && !(await isAdmin(env, admin))) {
    return json({ error: "You can only delete photos you uploaded." }, 403);
  }
  await env.PHOTOS.delete([`photos/${id}`, `thumbs/${id}`]);
  return json({ ok: true });
}

// ---------- Serving files ----------

async function serveFile(request, env, key) {
  if (!/^(photos|thumbs)\/[\w.-]+$/.test(key)) return new Response("Not found", { status: 404 });

  const obj = await env.PHOTOS.get(key, { onlyIf: request.headers, range: request.headers });
  if (!obj) return new Response("Not found", { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "public, max-age=31536000, immutable");
  if (new URL(request.url).searchParams.has("download")) {
    headers.set("content-disposition", `attachment; filename="${key.split("/")[1]}"`);
  }

  if (!("body" in obj) || !obj.body) return new Response(null, { status: 304, headers });

  // Range requests (needed for video playback, especially on iPhones).
  let status = 200;
  const range = parseRange(request.headers.get("range"), obj.size);
  if (range) {
    const [start, end] = range;
    headers.set("content-range", `bytes ${start}-${end}/${obj.size}`);
    headers.set("content-length", String(end - start + 1));
    status = 206;
  } else {
    headers.set("content-length", String(obj.size));
  }
  return new Response(request.method === "HEAD" ? null : obj.body, { status, headers });
}

// Mirrors how R2 reads a single "bytes=" range, so the headers match the body it returns.
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") return [Math.max(0, size - Number(m[2])), size - 1];
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start <= end ? [start, end] : null;
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });
}
