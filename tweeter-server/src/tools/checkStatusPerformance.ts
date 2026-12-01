// AI-assisted: see AI-ATTRIBUTION.md
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DynamoDBClient, DescribeTableCommand } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { StatusDto, AuthenticationResponse, PagedStatusItemResponse } from "tweeter-shared";
import { DynamoDBFollowDAO } from "../model/dao/dynamodb/DynamoDBFollowDAO";
import type { Page } from "../model/dao/DAOModels";
import { loadAliases } from "./loadTestData";

const run = promisify(execFile);

/** Run explicitly against a deployed stack and completed load manifest. */
async function main() {
  const required = (name: string) => { const value = process.env[name]; if (!value) throw new Error(`${name} is required.`); return value; };
  const manifest = JSON.parse(await readFile(required("TWEETER_LOAD_MANIFEST"), "utf8"));
  const expected = loadAliases(manifest.namespace, manifest.followers?.length);
  if (!manifest.complete || manifest.author !== expected.author || JSON.stringify(manifest.followers) !== JSON.stringify(expected.followers)) {
    throw new Error("A complete, unchanged load manifest is required.");
  }
  const region = required("AWS_REGION");
  const client = new DynamoDBClient({ region });
  const document = DynamoDBDocumentClient.from(client);
  const baseUrl = required("TWEETER_API_BASE_URL").replace(/\/$/, "");
  const password = required("TWEETER_TEST_PASSWORD");
  const logGroup = required("FEED_DELIVERY_LOG_GROUP");
  let token: string | undefined;
  const request = async <T>(route: string, body: unknown): Promise<T> => {
    const response = await fetch(`${baseUrl}${route}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const value = await response.json() as T & { success?: boolean; message?: string };
    if (!response.ok || value.success !== true) throw new Error(`${route} failed (HTTP ${response.status}).`);
    return value;
  };
  try {
    const table = await client.send(new DescribeTableCommand({ TableName: required("FEEDS_TABLE_NAME") }));
    const wcu = table.Table?.ProvisionedThroughput?.WriteCapacityUnits;
    if (table.Table?.BillingModeSummary?.BillingMode === "PAY_PER_REQUEST" || wcu !== 100) {
      throw new Error("Set the provisioned feed table and worker pacing to 100 WCU before this 10K performance check.");
    }
    // Verify the whole follower index has converged before starting the clock.
    const follows = new DynamoDBFollowDAO(document, required("FOLLOWS_TABLE_NAME"), required("USERS_TABLE_NAME"));
    const actual: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Page<string, string> = await follows.getFollowers(expected.author, 1000, cursor);
      actual.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    if (JSON.stringify(actual) !== JSON.stringify(expected.followers)) throw new Error("Follower index does not match manifest. Wait for propagation and retry.");

    const login = await request<AuthenticationResponse>("/user/login", { alias: expected.author, password });
    token = login.authToken.token;
    const text = `10K performance ${randomUUID()}`;
    const startedAt = Date.now();
    const started = performance.now();
    await request("/status/post", { token, status: { post: text, user: login.user, timestamp: startedAt } });
    const postMs = performance.now() - started;
    const story = await request<PagedStatusItemResponse>("/story/list", { token, userAlias: expected.author, pageSize: 10, lastItem: null });
    const posted = story.items.find((status) => status.post === text);
    if (!posted?.statusId) throw new Error("Posted status missing from story.");

    // CloudWatch ingestion may lag delivery. Receipt timestamps are recorded
    // after all DynamoDB writes succeed, so log-arrival latency is excluded.
    const receipts = new Map<string, number>();
    const wanted = new Set(expected.followers);
    const observeUntil = Date.now() + 180000;
    while (Date.now() < observeUntil && receipts.size < wanted.size) {
      const { stdout } = await run("aws", ["logs", "filter-log-events", "--region", region, "--log-group-name", logGroup,
        "--start-time", String(startedAt - 1000), "--filter-pattern", `{ $.event = "FeedBatchDelivered" && $.statusId = "${posted.statusId}" }`,
        "--output", "json", "--no-cli-pager"], { maxBuffer: 20 * 1024 * 1024, timeout: 30000 });
      const { events } = JSON.parse(stdout);
      for (const event of events ?? []) {
        const begin = event.message.indexOf('{');
        if (begin < 0) continue;
        const receipt = JSON.parse(event.message.slice(begin));
        if (receipt.event !== "FeedBatchDelivered" || receipt.statusId !== posted.statusId || !Number.isSafeInteger(receipt.deliveredAt)) continue;
        for (const alias of receipt.recipients ?? []) {
          if (wanted.has(alias)) receipts.set(alias, Math.min(receipts.get(alias) ?? Infinity, receipt.deliveredAt));
        }
      }
      if (receipts.size < wanted.size) await delay(3000);
    }
    const feedPages: { alias: string; milliseconds: number; correct: boolean }[] = [];
    for (const alias of [expected.followers[0], expected.followers[Math.floor(expected.followers.length / 2)], expected.followers.at(-1)!]) {
      const began = performance.now();
      const page = await request<PagedStatusItemResponse>("/feed/list", { token, userAlias: alias, pageSize: 10, lastItem: null });
      feedPages.push({ alias, milliseconds: performance.now() - began,
        correct: page.items.some((item: StatusDto) => JSON.stringify(item) === JSON.stringify(posted)) });
    }
    const maxDeliveryMs = receipts.size ? Math.max(...receipts.values()) - startedAt : null;
    const passed = postMs < 1000 && receipts.size === wanted.size && maxDeliveryMs !== null && maxDeliveryMs <= 120000 &&
      feedPages.every((page) => page.milliseconds < 1000 && page.correct);
    console.log(JSON.stringify({ passed, statusId: posted.statusId, feedWcu: wcu, postMs,
      deliveredFollowers: receipts.size, expectedFollowers: wanted.size, maxDeliveryMs, feedPages,
      evidence: "Every follower has a worker receipt after successful DynamoDB writes; three feed pages checked through the public API." }, null, 2));
    if (!passed) process.exitCode = 1;
  } finally {
    if (token) await request("/user/logout", { token });
    client.destroy();
  }
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
