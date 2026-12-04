/**
 * Submit images to inference.net async image embeddings, in groups.
 * Same behavior as python/submit.py: bounded concurrency, a target images/s,
 * retries, and a JSONL log for resume.
 * Each accepted group is printed as one JSON line and appended to the log.
 *
 * Usage (Node.js 22.18+, no dependencies; runs the .ts file directly):
 *   export INFERENCE_API_KEY=... INFERENCE_WEBHOOK_ID=... INFERENCE_MODEL=...
 *   # Recommended: pass https:// image URLs (or s3:// paths presigned locally) with 50 requests x 50 images = 2,500 images/group:
 *   REQUESTS_PER_GROUP=50 node examples/submit-embeddings.ts urls.csv
 *   AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... AWS_REGION=us-east-1 \
 *     PRESIGN_HOURS=72 REQUESTS_PER_GROUP=50 node examples/submit-embeddings.ts s3-manifest.csv
 *   # Local files (base64-encoded into data URLs; default 10 requests x 50 images = 500 images/group):
 *   node examples/submit-embeddings.ts ./images              # every .jpg/.jpeg/.png/.webp under a folder; id = relative path
 *   RATE=2000 CONCURRENCY=16 LOG=submitted.jsonl node examples/submit-embeddings.ts manifest.csv
 *   EMBED_DTYPE=float16 node examples/submit-embeddings.ts urls.csv  # half-size vectors
 *
 * A manifest CSV has header "id,path" (no quoted fields). Paths starting with https:// are sent
 * as image URLs; s3://bucket/key paths are presigned locally with SigV4 when PRESIGN_HOURS is set.
 *
 * Exit code 1 if any group or image failed; rerun the same command to retry only those.
 */
import { createHash, createHmac } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

const API_URL = `${process.env.INFERENCE_API_URL ?? "https://api.inference.net"}/v1/async/group/embeddings`;
// inference.net gives you the model id for your account.
const MODEL = process.env.INFERENCE_MODEL ?? "your-embedding-model-id";
const MAX_DATA_URI_CHARS = 512 * 1024; // per image; larger images are rejected by the API
const MAX_URL_CHARS = 4096;
const MAX_ATTEMPTS = 8;
const MIME: Record<string, string> = { ".jpg": "jpeg", ".jpeg": "jpeg", ".png": "png", ".webp": "webp", ".gif": "gif" };

const source = process.argv[2];
const apiKey = process.env.INFERENCE_API_KEY;
const webhookId = process.env.INFERENCE_WEBHOOK_ID;
if (!source || !apiKey || !webhookId) {
  console.error("Usage: INFERENCE_API_KEY=... INFERENCE_WEBHOOK_ID=... node examples/submit-embeddings.ts <folder|manifest.csv>");
  process.exit(2);
}
const LOG = process.env.LOG ?? "submitted.jsonl";
const RATE = Number(process.env.RATE ?? 1000); // target images/s
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 8); // groups in flight
const IMAGES_PER_REQUEST = Number(process.env.IMAGES_PER_REQUEST ?? 50); // 1-50
const REQUESTS_PER_GROUP = Number(process.env.REQUESTS_PER_GROUP ?? 10); // 1-50 (use 50 with image URLs)
const EMBED_DTYPE = process.env.EMBED_DTYPE ?? "float32"; // float16 halves each vector
const PRESIGN_HOURS = Number(process.env.PRESIGN_HOURS ?? 0); // 72-168 to presign s3:// paths locally
if (PRESIGN_HOURS && (Number.isNaN(PRESIGN_HOURS) || PRESIGN_HOURS < 72 || PRESIGN_HOURS > 168)) {
  console.error("PRESIGN_HOURS must be 72-168: a request can wait up to 72 h, and S3 signs for at most 7 days");
  process.exit(2);
}
const PRESIGN_SECONDS = Math.floor(PRESIGN_HOURS * 3600);
const AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID ?? "";
const AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY ?? "";
const AWS_SESSION_TOKEN = process.env.AWS_SESSION_TOKEN;
const AWS_REGION = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "";
const AWS_ENDPOINT_URL_S3 = process.env.AWS_ENDPOINT_URL_S3;
if (PRESIGN_SECONDS && (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY || !AWS_REGION)) {
  console.error("PRESIGN_HOURS requires AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, and AWS_REGION");
  process.exit(2);
}

type Item = { id: string; path: string };

const encodeRfc3986 = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** Locally signs an s3://bucket/key GET URL with AWS SigV4 (no network request to S3). */
function presignS3GetUrl(s3Path: string, expiresSeconds: number, now = new Date()): string {
  const withoutScheme = s3Path.slice("s3://".length);
  const slash = withoutScheme.indexOf("/");
  if (slash <= 0 || slash === withoutScheme.length - 1) throw new Error(`invalid s3:// path: ${s3Path}`);
  const bucket = withoutScheme.slice(0, slash);
  const key = withoutScheme.slice(slash + 1);
  const encodedKey = key.split("/").map(encodeRfc3986).join("/");

  const base = AWS_ENDPOINT_URL_S3
    ? new URL(AWS_ENDPOINT_URL_S3)
    : bucket.includes(".")
      ? new URL(`https://s3.${AWS_REGION}.amazonaws.com`)
      : new URL(`https://${bucket}.s3.${AWS_REGION}.amazonaws.com`);
  const pathStyle = Boolean(AWS_ENDPOINT_URL_S3) || bucket.includes(".");
  const basePath = base.pathname.replace(/\/+$/, "");
  const canonicalUri = pathStyle ? `${basePath}/${encodeRfc3986(bucket)}/${encodedKey}` : `/${encodedKey}`;

  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${AWS_REGION}/s3/aws4_request`;
  const params: [string, string][] = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${AWS_ACCESS_KEY_ID}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSeconds)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  if (AWS_SESSION_TOKEN) params.push(["X-Amz-Security-Token", AWS_SESSION_TOKEN]);
  params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalQuery = params.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");

  const canonicalRequest = ["GET", canonicalUri, canonicalQuery, `host:${base.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const kDate = hmac(`AWS4${AWS_SECRET_ACCESS_KEY}`, dateStamp);
  const kRegion = hmac(kDate, AWS_REGION);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  return `${base.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function listImages(src: string): Item[] {
  if (src.endsWith(".csv")) {
    const [header, ...rows] = readFileSync(src, "utf8").trim().split("\n");
    if (header?.trim() !== "id,path") throw new Error(`${src}: expected header "id,path"`);
    return rows.map((row) => {
      const comma = row.indexOf(",");
      return { id: row.slice(0, comma), path: row.slice(comma + 1).trim() };
    });
  }
  return readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => extname(file).toLowerCase() in MIME)
    .sort()
    .map((file) => ({ id: file, path: join(src, file) }));
}

/** S3 HOOK: replace or extend this to read from your own storage (or set PRESIGN_HOURS=72 to presign s3:// paths). */
async function readImage(path: string): Promise<Buffer> {
  if (path.startsWith("s3://")) throw new Error("s3:// paths need PRESIGN_HOURS=72 (recommended) or an S3 client in readImage()");
  return readFile(path);
}

async function imageUrl(path: string): Promise<string> {
  if (path.startsWith("https://")) return path;
  if (path.startsWith("s3://") && PRESIGN_SECONDS) return presignS3GetUrl(path, PRESIGN_SECONDS);
  return `data:image/${MIME[extname(path).toLowerCase()] ?? "jpeg"};base64,${(await readImage(path)).toString("base64")}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * POST one group; retry 409/429/5xx/network errors with backoff + jitter. Returns groupId.
 * Every attempt sends the same body and Idempotency-Key (a hash of the body), so a retry after
 * a timeout returns the first group instead of making a second one. If inference.net cannot
 * check the key, it still accepts the group, so a duplicate stays possible: key results by custom_id.
 */
async function postGroup(body: string): Promise<string> {
  const idempotencyKey = createHash("sha256").update(body).digest("hex");
  for (let attempt = 1; ; attempt++) {
    let error: string;
    let retryAfter: string | null = null;
    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
          "User-Agent": "embeddings-submit/1.0", // some default user agents (e.g. Python urllib) get 403
        },
        body,
        signal: AbortSignal.timeout(120_000),
      });
      if (response.ok) return ((await response.json()) as { groupId: string }).groupId;
      const detail = (await response.text()).slice(0, 500);
      // 409: the first POST with this key is still running.
      if (response.status !== 409 && response.status !== 429 && response.status < 500) {
        throw new Error(`HTTP ${response.status} (not retried): ${detail}`, { cause: "fatal" });
      }
      error = `HTTP ${response.status}: ${detail}`;
      retryAfter = response.headers.get("Retry-After");
    } catch (e) {
      if (e instanceof Error && e.cause === "fatal") throw e;
      error = `network error: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (attempt === MAX_ATTEMPTS) throw new Error(`gave up after ${attempt} attempts: ${error}`);
    const delay = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Math.random() * Math.min(60_000, 2 ** attempt * 1000);
    console.error(`  retry ${attempt} in ${(delay / 1000).toFixed(1)}s: ${error}`);
    await sleep(delay);
  }
}

// Spaces group starts so the run averages RATE images/s across all workers.
let nextStart = performance.now();
async function pace(images: number): Promise<void> {
  const start = Math.max(nextStart, performance.now());
  nextStart = start + (images / RATE) * 1000;
  await sleep(Math.max(0, start - performance.now()));
}

const done = new Set<string>();
if (existsSync(LOG)) {
  for (const line of readFileSync(LOG, "utf8").split("\n")) {
    if (line) for (const id of (JSON.parse(line) as { custom_ids: string[] }).custom_ids) done.add(id);
  }
}
// ponytail: the whole manifest and resume set live in memory; shard
// billion-image manifests into files of a few million rows, one process each.
const todo = listImages(source).filter((item) => !done.has(item.id));
const perGroup = IMAGES_PER_REQUEST * REQUESTS_PER_GROUP;
const groups: Item[][] = [];
for (let i = 0; i < todo.length; i += perGroup) groups.push(todo.slice(i, i + perGroup));
console.error(`${done.size} already submitted, ${todo.length} to go in ${groups.length} groups`);

let failures = 0;
async function submitGroup(group: Item[]): Promise<void> {
  await pace(group.length);
  const requests = [];
  const ids: string[] = [];
  for (let i = 0; i < group.length; i += IMAGES_PER_REQUEST) {
    const chunk: string[] = [];
    const uris: string[] = [];
    for (const { id, path } of group.slice(i, i + IMAGES_PER_REQUEST)) {
      let uri: string;
      try {
        uri = await imageUrl(path);
      } catch (e) {
        console.error(`SKIP ${id}: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      const limit = uri.startsWith("data:") ? MAX_DATA_URI_CHARS : MAX_URL_CHARS;
      if (uri.length > limit) {
        console.error(`SKIP ${id}: ${uri.length} chars > ${limit}; downscale it or shorten the URL`);
        continue;
      }
      chunk.push(id);
      uris.push(uri);
    }
    if (chunk.length === 0) continue;
    requests.push({
      model: MODEL,
      encoding_format: "base64",
      ...(EMBED_DTYPE === "float16" ? { embed_dtype: "float16" } : {}),
      input: uris.map((url) => [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }]),
      metadata: { custom_ids: chunk }, // response.data[i] is custom_ids[i]
    });
    ids.push(...chunk);
  }
  failures += group.length - ids.length;
  if (requests.length === 0) return;
  try {
    const groupId = await postGroup(JSON.stringify({ webhook_id: webhookId, requests }));
    const line = JSON.stringify({ groupId, custom_ids: ids, submitted_at: Date.now() / 1000 });
    appendFileSync(LOG, `${line}\n`);
    console.log(line);
  } catch (e) {
    console.error(`FAILED group of ${ids.length} starting ${ids[0]}: ${e instanceof Error ? e.message : String(e)}`);
    failures += ids.length;
  }
}

const started = performance.now();
let next = 0;
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (next < groups.length) await submitGroup(groups[next++]!);
  }),
);
const elapsed = (performance.now() - started) / 1000;
console.error(`done in ${elapsed.toFixed(1)}s (${Math.round(todo.length / elapsed)} images/s), ${failures} images not submitted`);
process.exit(failures ? 1 : 0);
