// AI-assisted: see AI-ATTRIBUTION.md
import type { Page, StoredStatus } from "../dao/DAOModels";
import type { FollowDAO } from "../dao/FollowDAO";
import type { FeedDAO } from "../dao/FeedDAO";
import { isStoredStatus } from "../dao/dynamodb/DynamoDBStatusStore";

export interface DeliveryJob {
  readonly status: StoredStatus;
  readonly recipients: readonly string[];
}

export interface DeliveryPublisher {
  publish(jobs: readonly DeliveryJob[], firstBatch: number): Promise<void>;
}

export function parseStatus(value: unknown): StoredStatus {
  if (!isStoredStatus(value)) throw new Error("Invalid queued status.");
  return value;
}

export function parseDelivery(value: unknown): DeliveryJob {
  const job = value as Partial<DeliveryJob> | null;
  if (!job || !Array.isArray(job.recipients) || job.recipients.length < 1 || job.recipients.length > 5000 ||
    job.recipients.some((alias) => typeof alias !== "string" || !alias.trim()) ||
    new Set(job.recipients).size !== job.recipients.length) throw new Error("Invalid delivery recipients.");
  return { status: parseStatus(job.status), recipients: job.recipients };
}

/** Only aliases are read; no per-follower profile requests or synchronous feed writes. */
export async function fanOut(status: StoredStatus, follows: Pick<FollowDAO, "getFollowers">,
  publisher: DeliveryPublisher, recipientsPerJob = 25,
  writeUnitsFor: (alias: string) => number = () => 1): Promise<void> {
  if (!Number.isInteger(recipientsPerJob) || recipientsPerJob < 1 || recipientsPerJob > 5000) {
    throw new Error("Delivery jobs must contain 1-5000 recipients.");
  }
  let cursor: string | null = null;
  let batchNumber = 0;
  let pending: string[] = [];
  let pendingUnits = 0;
  do {
    const page: Page<string, string> = await follows.getFollowers(status.status.user.alias, 1000, cursor);
    if (page.nextCursor !== null && (cursor !== null && page.nextCursor <= cursor)) {
      throw new Error("Follower pagination did not advance.");
    }
    const jobs: DeliveryJob[] = [];
    const flush = () => {
      jobs.push({ status, recipients: pending });
      pending = [];
      pendingUnits = 0;
    };
    for (const alias of page.items) {
      const units = writeUnitsFor(alias);
      if (!Number.isSafeInteger(units) || units < 1) throw new Error("Invalid feed write cost.");
      if (pending.length && pendingUnits + units > recipientsPerJob) flush();
      pending.push(alias);
      pendingUnits += units;
      // Budget both recipients and WCU so larger snapshots get shorter jobs.
      if (pending.length >= recipientsPerJob || pendingUnits >= recipientsPerJob) flush();
    }
    await publisher.publish(jobs, batchNumber);
    batchNumber += jobs.length;
    cursor = page.nextCursor;
  } while (cursor !== null);
  if (pending.length) await publisher.publish([{ status, recipients: pending }], batchNumber);
}

export async function deliver(job: DeliveryJob, feeds: Pick<FeedDAO, "putEntries">): Promise<void> {
  // Stable owner/post keys make queue redelivery safe, including partial writes.
  await feeds.putEntries(job.recipients, job.status);
}

export interface QueueEvent { Records: { messageId: string; body: string }[] }

/** Sequential processing also preserves FIFO ordering on the delivery queue. */
export async function processQueue(event: QueueEvent, process: (body: unknown) => Promise<void>) {
  const batchItemFailures: { itemIdentifier: string }[] = [];
  for (let index = 0; index < event.Records.length; index++) {
    const record = event.Records[index];
    try { await process(JSON.parse(record.body)); }
    catch (error) {
      console.error("Queue processing failed", { messageId: record.messageId, error });
      // With FIFO, later records must also retry after the first failure.
      batchItemFailures.push(...event.Records.slice(index).map(({ messageId }) => ({ itemIdentifier: messageId })));
      break;
    }
  }
  return { batchItemFailures };
}
