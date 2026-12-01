// AI-assisted: see AI-ATTRIBUTION.md
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { open } from "node:fs/promises";
import { DynamoDBClient, DescribeTableCommand, UpdateTableCommand } from "@aws-sdk/client-dynamodb";
import { BatchWriteCommand, DynamoDBDocumentClient, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import bcrypt from "bcryptjs";

export function loadAliases(namespace: string, followers = 10000) {
  if (!/^[a-z0-9]{6,20}$/.test(namespace)) throw new Error("Namespace must be 6-20 lowercase letters/digits.");
  if (!Number.isInteger(followers) || followers < 10000 || followers > 100000) throw new Error("Followers must be 10000-100000.");
  return { author: `@load-${namespace}-author`,
    followers: Array.from({ length: followers }, (_, i) => `@load-${namespace}-${String(i).padStart(6, "0")}`) };
}

export interface CapacitySnapshot { tableName: string; read: number; write: number; indexes: { name: string; read: number; write: number }[] }

async function waitActive(client: DynamoDBClient, tableName: string): Promise<void> {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const { Table } = await client.send(new DescribeTableCommand({ TableName: tableName }));
    if (Table?.TableStatus === "ACTIVE" && Table.GlobalSecondaryIndexes?.every((index) => index.IndexStatus === "ACTIVE") !== false) return;
    await delay(3000);
  }
  throw new Error(`Timed out waiting for ${tableName} capacity update.`);
}

async function setCapacity(client: DynamoDBClient, snapshot: CapacitySnapshot, write?: number) {
  await waitActive(client, snapshot.tableName);
  await client.send(new UpdateTableCommand({
    TableName: snapshot.tableName,
    ProvisionedThroughput: { ReadCapacityUnits: snapshot.read, WriteCapacityUnits: write ?? snapshot.write },
    ...(snapshot.indexes.length ? { GlobalSecondaryIndexUpdates: snapshot.indexes.map((index) => ({ Update: {
      IndexName: index.name, ProvisionedThroughput: { ReadCapacityUnits: index.read, WriteCapacityUnits: write ?? index.write },
    } })) } : {}),
  }));
  await waitActive(client, snapshot.tableName);
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const options = new Map<string, string>();
  let write = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--write" && !write) write = true;
    else if (["--namespace", "--followers", "--output", "--temporary-wcu"].includes(args[i]) && args[i + 1] && !options.has(args[i])) options.set(args[i], args[++i]);
    else throw new Error("Usage: --namespace NAME [--followers 10000] [--write --output NEW_FILE] [--temporary-wcu 200]");
  }
  const namespace = options.get("--namespace") ?? "";
  const aliases = loadAliases(namespace, Number(options.get("--followers") ?? 10000));
  const temporary = options.has("--temporary-wcu") ? Number(options.get("--temporary-wcu")) : undefined;
  if (temporary !== undefined && (!Number.isInteger(temporary) || temporary < 5 || temporary > 200)) throw new Error("Temporary WCU must be 5-200.");
  if (!write) {
    console.log(JSON.stringify({ mode: "dry-run", namespace, author: aliases.author, users: aliases.followers.length + 1,
      follows: aliases.followers.length, temporaryWcu: temporary ?? "unchanged", note: "No AWS calls or files written." }, null, 2));
    return;
  }
  const required = (key: string) => { const value = process.env[key]; if (!value) throw new Error(`${key} is required.`); return value; };
  const password = required("TWEETER_TEST_PASSWORD");
  if (!password.trim() || bcrypt.truncates(password)) throw new Error("Test password must contain 1-72 UTF-8 bytes.");
  const output = options.get("--output");
  if (!output) throw new Error("--write requires --output for a new manifest.");
  const usersTable = required("USERS_TABLE_NAME");
  const followsTable = required("FOLLOWS_TABLE_NAME");
  if (usersTable === followsTable) throw new Error("Users and follows tables must differ.");
  const client = new DynamoDBClient({ region: required("AWS_REGION") });
  const document = DynamoDBDocumentClient.from(client);
  const file = await open(output, "wx", 0o600);
  const snapshots: CapacitySnapshot[] = [];
  const changed: CapacitySnapshot[] = [];
  const manifest = { version: 1, complete: false, namespace, author: aliases.author, followers: aliases.followers, originalCapacity: snapshots };
  try {
    await file.writeFile(JSON.stringify(manifest, null, 2) + "\n");
    for (const tableName of [usersTable, followsTable]) {
      const { Table } = await client.send(new DescribeTableCommand({ TableName: tableName }));
      if (!Table?.ProvisionedThroughput?.WriteCapacityUnits || Table.BillingModeSummary?.BillingMode === "PAY_PER_REQUEST") {
        throw new Error("Load tooling requires provisioned users/follows tables.");
      }
      snapshots.push({ tableName, read: Table.ProvisionedThroughput.ReadCapacityUnits!, write: Table.ProvisionedThroughput.WriteCapacityUnits,
        indexes: (Table.GlobalSecondaryIndexes ?? []).map((index) => ({ name: index.IndexName!,
          read: index.ProvisionedThroughput!.ReadCapacityUnits!, write: index.ProvisionedThroughput!.WriteCapacityUnits! })) });
    }
    // Persist restoration settings before changing AWS capacity (also useful
    // after an uncatchable termination or a failed finally restoration).
    await file.truncate(0);
    await file.write(JSON.stringify(manifest, null, 2) + "\n", 0, "utf8");
    const profile = (alias: string) => ({ alias, firstName: "Load", lastName: alias === aliases.author ? "Author" : "Follower", imageUrl: "" });
    const authorHash = await bcrypt.hash(password, 12);
    // Reserve the namespace before any capacity increases or follower writes.
    // An existing author causes a conditional failure; reruns never reset counts.
    await document.send(new PutCommand({ TableName: usersTable, Item: { ...profile(aliases.author), passwordHash: authorHash,
      followerCount: 0, followeeCount: 0 }, ConditionExpression: "attribute_not_exists(alias)" }));
    if (temporary !== undefined) {
      for (const snapshot of snapshots) {
        if (snapshot.write === temporary && snapshot.indexes.every((index) => index.write === temporary)) continue;
        changed.push(snapshot); // Includes accepted updates whose waiter may fail.
        await setCapacity(client, snapshot, temporary);
      }
    }
    // Generated followers have an unknown random password; no plaintext is saved.
    const followerHash = await bcrypt.hash(randomBytes(32).toString("hex"), 12);
    const userWcu = temporary ?? snapshots[0].write;
    const followWcu = temporary ?? Math.min(snapshots[1].write, ...snapshots[1].indexes.map((index) => index.write));
    // Conditional user writes avoid BatchWriteItem's unconditional overwrites.
    // Followers are spread across keys; follows use 25-item batches below.
    for (let start = 0; start < aliases.followers.length; start += 25) {
      const group = aliases.followers.slice(start, start + 25);
      const began = Date.now();
      // Five concurrent requests bound sockets and SDK retries.
      for (let offset = 0; offset < group.length; offset += 5) {
        await Promise.all(group.slice(offset, offset + 5).map((alias) => document.send(new PutCommand({
          TableName: usersTable, Item: { ...profile(alias), passwordHash: followerHash, followerCount: 0, followeeCount: 1 },
          ConditionExpression: "attribute_not_exists(alias)",
        }))));
      }
      let pending = group.map((followerAlias) => ({ PutRequest: { Item: { followerAlias, followeeAlias: aliases.author } } }));
      for (let attempt = 0; pending.length; attempt++) {
        if (attempt === 12) throw new Error("Unprocessed follow writes remain after retries.");
        const response = await document.send(new BatchWriteCommand({ RequestItems: { [followsTable]: pending } }));
        pending = (response.UnprocessedItems?.[followsTable] ?? []) as typeof pending;
        if (pending.length) await delay(Math.min(100 * 2 ** attempt, 3000));
      }
      await delay(Math.max(0, Math.ceil(group.length * 1000 / (Math.min(userWcu, followWcu) * 0.9)) - (Date.now() - began)));
      if ((start + group.length) % 1000 === 0) console.log(`Created ${start + group.length} followers.`);
    }
    await document.send(new UpdateCommand({ TableName: usersTable, Key: { alias: aliases.author },
      UpdateExpression: "SET followerCount = :count", ExpressionAttributeValues: { ":count": aliases.followers.length } }));
    manifest.complete = true;
    await file.truncate(0);
    await file.write(JSON.stringify(manifest, null, 2) + "\n", 0, "utf8");
    console.log(`Created ${aliases.followers.length + 1} users and ${aliases.followers.length} follows. Manifest: ${output}`);
  } finally {
    const failures: string[] = [];
    // Always attempt every restoration, even if another table's restore fails.
    for (const snapshot of changed.reverse()) {
      try { await setCapacity(client, snapshot); console.log(`Restored capacity for ${snapshot.tableName}.`); }
      catch (error) { failures.push(snapshot.tableName); console.error("CAPACITY RESTORE REQUIRED", snapshot, error); }
    }
    await file.close();
    client.destroy();
    if (!manifest.complete) console.error("Seed incomplete; manifest retained. Partial accounts/follows remain; do not reuse this namespace without reviewed cleanup.");
    if (failures.length) throw new Error(`Restore capacity manually for: ${failures.join(", ")}`);
  }
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
