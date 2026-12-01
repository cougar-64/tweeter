/** @jest-environment node */
// AI-assisted: see AI-ATTRIBUTION.md
import { instance, mock, verify, when, anything, capture } from "@typestrong/ts-mockito";
import { SQSClient, SendMessageBatchCommand, SendMessageCommand } from "@aws-sdk/client-sqs";
import { marshall } from "@aws-sdk/util-dynamodb";
import { fanOut, deliver, parseDelivery, processQueue, type DeliveryPublisher } from "../../../tweeter-server/src/model/queue/FeedDelivery";
import { SQSDeliveryPublisher } from "../../../tweeter-server/src/model/queue/SQSDeliveryPublisher";
import { deliveryDelay } from "../../../tweeter-server/src/lambda/queue/FeedDeliveryLambda";
import type { FollowDAO } from "../../../tweeter-server/src/model/dao/FollowDAO";
import type { FeedDAO } from "../../../tweeter-server/src/model/dao/FeedDAO";
import type { StoredStatus } from "../../../tweeter-server/src/model/dao/DAOModels";

const status: StoredStatus = {
  statusId: "test-status", timestamp: 1234,
  status: { post: "Hello", timestamp: 1234, statusId: "test-status",
    user: { firstName: "Test", lastName: "Author", alias: "@author", imageUrl: "image.png" } },
};

afterEach(() => jest.restoreAllMocks());

it("fans out 10,000 followers across pages into exactly 400 immutable batches", async () => {
  const aliases = Array.from({ length: 10000 }, (_, i) => `@reader${String(i).padStart(5, "0")}`);
  const follows = mock<FollowDAO>();
  const publisher = mock<DeliveryPublisher>();
  when(follows.getFollowers("@author", 1000, anything())).thenCall(async (_alias, size, cursor) => {
    const start = cursor === null ? 0 : aliases.indexOf(cursor) + 1;
    const items = aliases.slice(start, start + size);
    return { items, nextCursor: start + size < aliases.length ? items[items.length - 1] : null };
  });
  await fanOut(status, instance(follows), instance(publisher));
  verify(publisher.publish(anything(), anything())).times(10);
  const calls = Array.from({ length: 10 }, (_, i) => capture(publisher.publish).byCallIndex(i));
  const jobs = calls.flatMap(([batch]) => batch);
  expect(jobs).toHaveLength(400);
  expect(jobs.flatMap((job) => job.recipients)).toEqual(aliases);
  expect(jobs.every((job) => job.status === status && job.recipients.length === 25)).toBe(true);
  expect(calls.map(([, offset]) => offset)).toEqual(Array.from({ length: 10 }, (_, i) => i * 40));
});

it("propagates follower query and publishing failures and rejects stuck pagination", async () => {
  const publisher = { publish: jest.fn().mockResolvedValue(undefined) };
  const follows = { getFollowers: jest.fn().mockResolvedValue({ items: ["@reader"], nextCursor: "@reader" }) };
  await expect(fanOut(status, follows, publisher)).rejects.toThrow("pagination did not advance");
  follows.getFollowers.mockRejectedValueOnce(new Error("query failed"));
  await expect(fanOut(status, follows, publisher)).rejects.toThrow("query failed");
  publisher.publish.mockRejectedValueOnce(new Error("queue failed"));
  await expect(fanOut(status, follows, publisher)).rejects.toThrow("queue failed");
});

it("replays the same persisted identity for idempotent feed writes", async () => {
  const feeds = mock<FeedDAO>();
  const job = { status, recipients: ["@one", "@two"] };
  await deliver(job, instance(feeds));
  await deliver(job, instance(feeds));
  verify(feeds.putEntries(job.recipients, status)).twice();
});

it("reports failures and later unprocessed messages without acknowledging lost writes", async () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  const process = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("write failed"));
  expect(await processQueue({ Records: [1, 2, 3].map((id) => ({ messageId: String(id), body: "{}" })) }, process))
    .toEqual({ batchItemFailures: [{ itemIdentifier: "2" }, { itemIdentifier: "3" }] });
  expect(process).toHaveBeenCalledTimes(2);
});

it("validates queue bodies before accessing storage", () => {
  expect(parseDelivery({ status, recipients: ["@reader"] })).toEqual({ status, recipients: ["@reader"] });
  for (const recipients of [[], [""], ["@a", "@a"], Array(26).fill("@a")]) {
    expect(() => parseDelivery({ status, recipients })).toThrow();
  }
  expect(() => parseDelivery({ status: {}, recipients: ["@a"] })).toThrow();
});

it("publishes SQS batches of ten into two FIFO groups and catches partial SQS failures", async () => {
  const client = new SQSClient({ region: "us-east-1" });
  const send = jest.spyOn(client, "send").mockImplementation(async () => ({ $metadata: {} }));
  const publisher = new SQSDeliveryPublisher(client, "queue");
  const jobs = Array.from({ length: 21 }, (_, i) => ({ status, recipients: [`@${i}`] }));
  await publisher.publish(jobs, 5);
  const inputs = send.mock.calls.map(([command]) => (command as SendMessageBatchCommand).input);
  expect(inputs.map((input) => input.Entries!.length)).toEqual([10, 10, 1]);
  expect(inputs.flatMap((input) => input.Entries!.map((entry) => entry.MessageGroupId)))
    .toEqual(jobs.map((_, i) => String((i + 5) % 2)));
  send.mockImplementationOnce(async () => ({ Failed: [{ Id: "0", SenderFault: false, Code: "Unavailable" }], $metadata: {} }));
  await expect(publisher.publish(jobs, 0)).rejects.toThrow("SQS rejected");
  client.destroy();
});

it("pacing accounts for both FIFO groups, actual item size, and the 100-WCU ceiling", () => {
  const aliases = Array.from({ length: 25 }, (_, i) => `@${i}`);
  expect(deliveryDelay(aliases, status, 100)).toBe(511);
  expect(deliveryDelay(aliases, status, 5)).toBe(10205);
  const large = { ...status, status: { ...status.status, post: "x".repeat(2000) } };
  expect(deliveryDelay(aliases, large, 100)).toBeGreaterThan(1000);
  expect(() => deliveryDelay(aliases, status, 101)).toThrow();
});

it("dispatches only story INSERTs and returns stream sequence failures for replay", async () => {
  const { SQSClient: Client } = await import("@aws-sdk/client-sqs");
  const send = jest.spyOn(Client.prototype, "send").mockImplementation(async () => ({ $metadata: {} }));
  const previous = process.env.POST_STATUS_QUEUE_URL;
  process.env.POST_STATUS_QUEUE_URL = "queue";
  try {
    const { handler } = await import("../../../tweeter-server/src/lambda/queue/StoryDispatchLambda");
    const record = { eventName: "INSERT", dynamodb: { SequenceNumber: "1", NewImage: marshall(status) } };
    expect(await handler({ Records: [{ eventName: "MODIFY" }, record] })).toEqual({ batchItemFailures: [] });
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse((send.mock.calls[0][0] as SendMessageCommand).input.MessageBody!)).toEqual(status);
    jest.spyOn(console, "error").mockImplementation(() => {});
    send.mockImplementationOnce(async () => { throw new Error("Queue unavailable"); });
    expect(await handler({ Records: [record] })).toEqual({ batchItemFailures: [{ itemIdentifier: "1" }] });
  } finally {
    if (previous === undefined) delete process.env.POST_STATUS_QUEUE_URL;
    else process.env.POST_STATUS_QUEUE_URL = previous;
  }
});
