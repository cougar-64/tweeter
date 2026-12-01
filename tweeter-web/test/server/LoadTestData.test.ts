/** @jest-environment node */
// AI-assisted: see AI-ATTRIBUTION.md
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DynamoDBClient, UpdateTableCommand, DescribeTableCommand } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { loadAliases, main } from "../../../tweeter-server/src/tools/loadTestData";

afterEach(() => jest.restoreAllMocks());

it("creates 10,000 unique follower aliases separate from existing passoff users", () => {
  const aliases = loadAliases("passoff202612");
  expect(new Set([aliases.author, ...aliases.followers]).size).toBe(10001);
  expect([...aliases.followers].sort()).toEqual(aliases.followers);
  expect(aliases.author).toBe("@load-passoff202612-author");
  expect(() => loadAliases("../unsafe")).toThrow();
  expect(() => loadAliases("passoff202612", 9999)).toThrow();
});

it("dry runs make no AWS calls and create no output files", async () => {
  const send = jest.spyOn(DynamoDBClient.prototype, "send");
  const log = jest.spyOn(console, "log").mockImplementation(() => {});
  await main(["--namespace", "preview123", "--temporary-wcu", "200"]);
  expect(send).not.toHaveBeenCalled();
  expect(JSON.parse(log.mock.calls[0][0]).users).toBe(10001);
});

it("restores both tables and the followers index when follower creation fails", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "tweeter-load-"));
  const output = path.join(directory, "manifest.json");
  jest.replaceProperty(process, "env", { ...process.env, AWS_REGION: "us-east-1", USERS_TABLE_NAME: "users",
    FOLLOWS_TABLE_NAME: "follows", TWEETER_TEST_PASSWORD: "test-only-password" });
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  const send = jest.spyOn(DynamoDBClient.prototype, "send").mockImplementation(async (command) => {
    if (command instanceof DescribeTableCommand) return { Table: {
      TableStatus: "ACTIVE", ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: command.input.TableName === "users" ? 5 : 2 },
      GlobalSecondaryIndexes: command.input.TableName === "follows" ? [{ IndexName: "FollowersIndex", IndexStatus: "ACTIVE",
        ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 2 } }] : [],
    } };
    return {};
  });
  jest.spyOn(DynamoDBDocumentClient.prototype, "send").mockImplementation(async (command) => {
    if (command instanceof PutCommand && !String(command.input.Item!.alias).endsWith("-author")) throw new Error("User write failed");
    return {};
  });
  try {
    await expect(main(["--namespace", "failure123", "--write", "--temporary-wcu", "200", "--output", output])).rejects.toThrow("User write failed");
    const updates = send.mock.calls.map(([command]) => command).filter((command) => command instanceof UpdateTableCommand)
      .map((command) => (command as UpdateTableCommand).input);
    expect(updates.map((input) => [input.TableName, input.ProvisionedThroughput!.WriteCapacityUnits]))
      .toEqual([["users", 200], ["follows", 200], ["follows", 2], ["users", 5]]);
    expect(updates[2].GlobalSecondaryIndexUpdates![0].Update!.ProvisionedThroughput!.WriteCapacityUnits).toBe(2);
    const manifest = JSON.parse(await readFile(output, "utf8"));
    expect(manifest.complete).toBe(false);
    expect(manifest.originalCapacity.map((snapshot: { write: number }) => snapshot.write)).toEqual([5, 2]);
    expect(JSON.stringify(manifest)).not.toContain("test-only-password");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
