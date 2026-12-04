import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { AwsClient } from "aws4fetch";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { decode, iterGroup, type GroupObject } from "../examples/typescript/read-results.ts";

const execFileAsync = promisify(execFile);
const base64 = (array: Float32Array | Uint16Array) => Buffer.from(array.buffer).toString("base64");

interface CapturedGroupRequest {
  headers: IncomingMessage["headers"];
  body: {
    webhook_id: string;
    requests: {
      model: string;
      encoding_format: string;
      input: { role: string; content: { type: string; image_url: { url: string } }[] }[][];
      metadata: { custom_ids: string[] };
    }[];
  };
}

describe("read-results decode", () => {
  it("decodes little-endian float32 and float16", () => {
    expect([...decode(base64(new Float32Array([0.5, -2])))]).toEqual([0.5, -2]);
    // 0x3800 = 0.5, 0xc000 = -2, 0x0001 = smallest subnormal, 0x7c00 = Infinity
    expect([...decode(base64(new Uint16Array([0x3800, 0xc000, 0x0001, 0x7c00])), "float16")]).toEqual([0.5, -2, 2 ** -24, Infinity]);
  });

  it("decodes each generation with the embed_dtype of its own request", () => {
    const doc: GroupObject = {
      data: {
        generations: [
          { id: "a", state: "Success", request: { metadata: { custom_ids: ["x"] }, embed_dtype: "float16" }, response: { data: [{ index: 0, embedding: base64(new Uint16Array([0x3c00])) }] } },
          { id: "b", state: "Success", request: { metadata: { custom_ids: ["y"] } }, response: { data: [{ index: 0, embedding: base64(new Float32Array([1])) }] } },
        ],
      },
    };
    expect([...iterGroup(doc)].map(([id, vec]) => [id, [...vec]])).toEqual([["x", [1]], ["y", [1]]]);
  });
});

describe("image URL submission examples", () => {
  const captured: CapturedGroupRequest[] = [];
  let apiUrl = "";
  let workDir = "";
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "webhook-s3-examples-"));
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedGroupRequest["body"];
      captured.push({ headers: req.headers, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ groupId: `grp_test_${captured.length}`, groupSize: body.requests.length }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    apiUrl = `http://127.0.0.1:${port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  afterAll(async () => {
    await closeServer();
    rmSync(workDir, { recursive: true, force: true });
  });

  const baseEnv = () => ({
    ...process.env,
    INFERENCE_API_URL: apiUrl,
    INFERENCE_API_KEY: "inf_test_key",
    INFERENCE_WEBHOOK_ID: "wh_test_123",
    INFERENCE_MODEL: "your-embedding-model-id",
  });

  it("examples/curl.sh submits https:// URLs without query params in custom_ids and still encodes local files", async () => {
    captured.length = 0;
    const pngPath = join(workDir, "dot.png");
    writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const presigned = "https://my-bucket.s3.us-east-1.amazonaws.com/cats/0001.jpg?X-Amz-Signature=deadbeef";
    const { stdout } = await execFileAsync("bash", ["examples/curl.sh", presigned, pngPath], { env: baseEnv() });
    expect(JSON.parse(stdout)).toEqual({ groupId: "grp_test_1", groupSize: 1 });
    expect(captured).toHaveLength(1);
    const req = captured[0]!.body.requests[0]!;
    expect(req.input.map((entry) => entry[0]!.content[0]!.image_url.url)).toEqual([
      presigned,
      `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64")}`,
    ]);
    expect(req.metadata.custom_ids).toEqual([
      "https://my-bucket.s3.us-east-1.amazonaws.com/cats/0001.jpg",
      "dot.png",
    ]);
  });

  it("examples/typescript/embed-minimal.ts submits https:// URLs directly and encodes local files", async () => {
    captured.length = 0;
    const jpgPath = join(workDir, "sample.jpg");
    writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff]));

    const signed = "https://cdn.example.com/cats/0002.jpg?token=secret";
    const { stdout } = await execFileAsync("node", ["examples/typescript/embed-minimal.ts", signed, jpgPath], {
      env: baseEnv(),
    });
    expect(JSON.parse(stdout)).toEqual({ groupId: "grp_test_1", groupSize: 1 });
    expect(captured).toHaveLength(1);
    const req = captured[0]!.body.requests[0]!;
    expect(req.input.map((entry) => entry[0]!.content[0]!.image_url.url)).toEqual([
      signed,
      `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff]).toString("base64")}`,
    ]);
    expect(req.metadata.custom_ids).toEqual(["https://cdn.example.com/cats/0002.jpg", jpgPath]);
  });

  it("examples/submit-embeddings.ts submits https:// URLs and locally SigV4-presigns s3:// paths", async () => {
    captured.length = 0;
    const manifestPath = join(workDir, "urls.csv");
    const logPath = join(workDir, "submitted.jsonl");
    writeFileSync(
      manifestPath,
      [
        "id,path",
        "cats/0001.jpg,https://cdn.example.com/cats/0001.jpg",
        "cats/0002.jpg,s3://my-images/cats/0002 (1).jpg",
      ].join("\n") + "\n",
    );

    const { stdout } = await execFileAsync("node", ["examples/submit-embeddings.ts", manifestPath], {
      env: {
        ...baseEnv(),
        LOG: logPath,
        REQUESTS_PER_GROUP: "50",
        PRESIGN_HOURS: "72",
        AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
        AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        AWS_REGION: "us-east-1",
      },
    });
    expect(JSON.parse(stdout.trim())).toMatchObject({
      groupId: "grp_test_1",
      custom_ids: ["cats/0001.jpg", "cats/0002.jpg"],
    });
    expect(captured).toHaveLength(1);
    const urls = captured[0]!.body.requests[0]!.input.map((entry) => entry[0]!.content[0]!.image_url.url);
    expect(urls[0]).toBe("https://cdn.example.com/cats/0001.jpg");

    // Cross-check the zero-dependency SigV4 signature against aws4fetch for the exact same timestamp.
    const presigned = new URL(urls[1]!);
    expect(presigned.origin).toBe("https://my-images.s3.us-east-1.amazonaws.com");
    expect(presigned.pathname).toBe("/cats/0002%20%281%29.jpg");
    expect(presigned.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(presigned.searchParams.get("X-Amz-Expires")).toBe("259200");
    expect(presigned.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    const amzDate = presigned.searchParams.get("X-Amz-Date")!;
    const aws = new AwsClient({
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "s3",
    });
    const reference = await aws.sign(
      "https://my-images.s3.us-east-1.amazonaws.com/cats/0002%20%281%29.jpg?X-Amz-Expires=259200",
      { aws: { signQuery: true, datetime: amzDate } },
    );
    expect(presigned.searchParams.get("X-Amz-Signature")).toBe(new URL(reference.url).searchParams.get("X-Amz-Signature"));
  });

  it("examples/submit-embeddings.ts presigns path-style URLs when AWS_ENDPOINT_URL_S3 is set", async () => {
    captured.length = 0;
    const manifestPath = join(workDir, "r2.csv");
    const logPath = join(workDir, "r2-submitted.jsonl");
    writeFileSync(manifestPath, "id,path\ncats/0003.jpg,s3://my-r2/cats/0003.jpg\n");

    await execFileAsync("node", ["examples/submit-embeddings.ts", manifestPath], {
      env: {
        ...baseEnv(),
        LOG: logPath,
        PRESIGN_HOURS: "72",
        AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
        AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        AWS_REGION: "auto",
        AWS_ENDPOINT_URL_S3: "https://account123.r2.cloudflarestorage.com",
      },
    });
    const presigned = new URL(captured[0]!.body.requests[0]!.input[0]![0]!.content[0]!.image_url.url);
    expect(presigned.origin).toBe("https://account123.r2.cloudflarestorage.com");
    expect(presigned.pathname).toBe("/my-r2/cats/0003.jpg");
    const amzDate = presigned.searchParams.get("X-Amz-Date")!;
    const aws = new AwsClient({
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "auto",
      service: "s3",
    });
    const reference = await aws.sign(
      "https://account123.r2.cloudflarestorage.com/my-r2/cats/0003.jpg?X-Amz-Expires=259200",
      { aws: { signQuery: true, datetime: amzDate } },
    );
    expect(presigned.searchParams.get("X-Amz-Signature")).toBe(new URL(reference.url).searchParams.get("X-Amz-Signature"));
  });
});
